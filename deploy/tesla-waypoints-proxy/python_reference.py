"""Private, one-request adapter around the pinned Maps2Tesla Fleet SDK."""
import asyncio
import base64
from contextlib import asynccontextmanager
import hashlib
from importlib.metadata import version
import json
import logging
import re
import sys

import aiohttp
from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec
from google.protobuf.message import DecodeError
from google.protobuf.unknown_fields import UnknownFieldSet
from tesla_fleet_api.exceptions import (
    NotOnWhitelistFault, TeslaFleetError, TeslaFleetMessageFaultUnknownKeyId,
)
from tesla_fleet_api.tesla.fleet import TeslaFleetApi
from tesla_fleet_api.tesla.vehicle import commands
from tesla_fleet_api.tesla.vehicle.signed import VehicleSigned
from tesla_protocol.command.car_server_pb2 import Action, Response
from tesla_protocol.command.universal_message_pb2 import Domain, Flags, RoutableMessage

ORIGIN = "https://fleet-api.prd.na.vn.cloud.tesla.com"
PROFILES = {"1.24.0": "6.3.0", "1.25.0": "6.3.2"}
INFOTAINMENT = Domain.DOMAIN_INFOTAINMENT
PLACE = re.compile(r"refId:[A-Za-z0-9_-]{10,512}")
VIN = re.compile(r"[A-HJ-NPR-Z0-9]{17}")


class NoRetry(Exception):
    """The one permitted Action attempt may already have succeeded."""


def enum_label(message, field):
    value = getattr(message, field)
    item = message.DESCRIPTOR.fields_by_name[field].enum_type.values_by_number.get(value)
    return item.name if item else str(value)


def varint_length(value):
    return max(1, (value.bit_length() + 6) // 7)


def consume_varint(data, start):
    value = 0
    for offset in range(10):
        byte = data[start + offset]
        value |= (byte & 127) << (offset * 7)
        if byte < 128:
            return value, start + offset + 1
    raise ValueError("oversized varint")


def has_enum_on_wire(payload, outer_tag, inner_tag):
    """Read field presence in the original response, including explicit zero."""
    def fields(data, position=0, group=None):
        while position < len(data):
            tag, position = consume_varint(data, position)
            number, wire = tag >> 3, tag & 7
            if wire == 4:
                if group != number:
                    raise ValueError("invalid protobuf group")
                return position
            value = None
            if wire == 0:
                value, position = consume_varint(data, position)
            elif wire in (1, 5):
                position += 8 if wire == 1 else 4
            elif wire == 2:
                size, position = consume_varint(data, position)
                value = data[position:position + size]
                position += size
            elif wire == 3:
                position = yield from skip_group(data, position, number)
            else:
                raise ValueError("invalid protobuf wire type")
            yield number, wire, value
        return position

    def skip_group(data, position, number):
        iterator = fields(data, position, number)
        while True:
            try:
                next(iterator)
            except StopIteration as done:
                return done.value
        yield  # Enables yield from without exposing group fields.

    return any(inner == inner_tag and kind == 0
               for outer, wire, value in fields(payload) if outer == outer_tag and wire == 2
               for inner, kind, _ in fields(value))


def unknown_stats(message):
    def measure(fields):
        sizes = []
        for field in fields:
            tag_size = varint_length(field.field_number << 3)
            if field.wire_type == 0:
                size = varint_length(field.data)
            elif field.wire_type in (1, 5):
                size = 8 if field.wire_type == 1 else 4
            elif field.wire_type == 2:
                size = varint_length(len(field.data)) + len(field.data)
            else:
                size = tag_size + sum(length for _, length in measure(field.data))
            sizes.append((field.field_number, tag_size + size))
        return sizes

    result = measure(UnknownFieldSet(message))
    for descriptor, value in message.ListFields():
        if descriptor.message_type is None:
            continue
        if descriptor.is_repeated:
            if descriptor.message_type.GetOptions().map_entry:
                if descriptor.message_type.fields_by_name["value"].message_type is not None:
                    for element in value.values():
                        result.extend(unknown_stats(element))
            else:
                for element in value:
                    result.extend(unknown_stats(element))
        else:
            result.extend(unknown_stats(value))
    return result


def new_diagnostics(profile):
    return {
        "proxyImplementation": "TESLA_PYTHON_REFERENCE", "sdkName": "tesla-fleet-api",
        "sdkCommit": None, "sdkVersion": profile,
        "protocolVersion": PROFILES[profile], "protobufVersion": "7.36.2",
        "waypointsFormat": "PLACE_ID", "authMethod": "HMAC",
        "sessionDomains": ["DOMAIN_INFOTAINMENT"], "sessionRequestDomains": [],
        "sessionRequestCount": 0, "signedActionRequestCount": 0,
        "unknownFieldNumbers": [], "vehicleExecutionConfirmed": False,
        "successDecision": "RESPONSE_DIAGNOSTICS_UNAVAILABLE",
        **dict.fromkeys((
            "sessionEstablished", "teslaHttpStatus", "routableMessageBytes",
            "responseReceived", "responseCorrelationMatched", "responseAuthenticated",
            "responseEncrypted", "responseDecoded", "responsePayloadBytes",
            "decodedPayloadBytes", "routableMessageStatusPresent", "routableMessageFaultCode",
            "actionStatusPresent", "operationStatusFieldPresent", "operationStatusCode",
            "unknownFieldCount", "unknownFieldBytes", "sdkReturnedError",
        )),
    }


class FleetBoundary:
    def __init__(self, session, vin, waypoints, diagnostics):
        self.session = session
        self.url = f"{ORIGIN}/api/1/vehicles/{vin}/signed_command"
        self.waypoints = waypoints
        self.diagnostics = diagnostics
        self.action = False

    @asynccontextmanager
    async def request(self, method, url, **kwargs):
        if str(method) != "POST" or url != self.url:
            raise ValueError("unexpected Fleet endpoint")
        d = self.diagnostics
        message = RoutableMessage.FromString(base64.b64decode(kwargs["json"]["routable_message"], validate=True))
        if message.to_destination.domain != INFOTAINMENT:
            raise ValueError("unexpected VCP domain")
        handshake = message.HasField("session_info_request")
        self.action = not handshake
        if handshake:
            d["sessionRequestCount"] += 1
            d["sessionRequestDomains"] = ["DOMAIN_INFOTAINMENT"]
        else:
            if d["signedActionRequestCount"]:
                raise NoRetry()
            payload = message.protobuf_message_as_bytes
            action = Action.FromString(payload)
            request = action.vehicleAction.navigationWaypointsRequest
            if (not action.vehicleAction.HasField("navigationWaypointsRequest")
                    or request.waypoints != self.waypoints
                    or not message.signature_data.HasField("HMAC_Personalized_data")):
                raise ValueError("unexpected VCP Action")
            field = action.vehicleAction.DESCRIPTOR.fields_by_name["navigationWaypointsRequest"]
            d.update(commandFieldNumber=field.number, commandDomain="DOMAIN_INFOTAINMENT",
                     requestAuthMethod="HMAC", requestFlags=message.flags,
                     encryptResponseRequested=bool(message.flags & (1 << Flags.FLAG_ENCRYPT_RESPONSE)),
                     tripPlanOptionsPresent=request.HasField("trip_plan_options"),
                     commandPayloadBytes=len(payload), commandPayloadSha256=hashlib.sha256(payload).hexdigest(),
                     signedActionRequestCount=1)
        async with self.session.request(method, url, allow_redirects=False, **kwargs) as response:
            if self.action:
                d["teslaHttpStatus"] = response.status
            yield response


class ObservedVehicle(VehicleSigned):
    async def signed_command(self, routable_message):
        result = await super().signed_command(routable_message)
        if self.parent.session.action:
            d = self.parent.session.diagnostics
            try:
                envelope = base64.b64decode(result["response"], validate=True)
            except (KeyError, ValueError, TypeError):
                d["successDecision"] = "FLEET_RESPONSE_DECODE_FAILED"
            else:
                d["routableMessageBytes"] = len(envelope)
                d["responseReceived"] = bool(envelope)
                if not envelope:
                    d["successDecision"] = "EMPTY_ROUTABLE_RESPONSE"
        return result

    def validate_msg(self, message, request_uuid):
        if self.parent.session.action:
            d = self.parent.session.diagnostics
            d.update(responseCorrelationMatched=(message.request_uuid == request_uuid if message.request_uuid else None),
                     responsePayloadBytes=len(message.protobuf_message_as_bytes),
                     responseEncrypted=message.signature_data.HasField("AES_GCM_Response_data"),
                     routableMessageStatusPresent=message.HasField("signedMessageStatus"))
            if message.HasField("from_destination"):
                d["responseDomain"] = enum_label(message.from_destination, "domain")
            if not d["responseEncrypted"]:
                d["responseAuthenticated"] = False
            if d["routableMessageStatusPresent"]:
                status = message.signedMessageStatus
                d.update(routableMessageFault=enum_label(status, "signed_message_fault"),
                         routableMessageFaultCode=status.signed_message_fault,
                         routableMessageOperationStatus=enum_label(status, "operation_status"))
                if status.signed_message_fault or status.operation_status:
                    d["successDecision"] = "ROUTABLE_MESSAGE_ERROR"
        return super().validate_msg(message, request_uuid)


def observe_response(data, diagnostics):
    d = diagnostics
    d["decodedPayloadBytes"] = len(data)
    if d["responseEncrypted"]:
        # The SDK only reaches CarServer decoding after AES-GCM and replay checks.
        d["responseAuthenticated"] = True
    try:
        response = Response.FromString(data)
    except DecodeError:
        d.update(responseDecoded=False, successDecision="RESPONSE_DECODE_FAILED")
        raise
    d["responseDecoded"] = True
    fields = unknown_stats(response)
    d.update(unknownFieldCount=len(fields), unknownFieldNumbers=sorted({key for key, _ in fields})[:128],
             unknownFieldBytes=sum(size for _, size in fields))
    d["actionStatusPresent"] = response.HasField("actionStatus")
    if not d["actionStatusPresent"]:
        d["successDecision"] = "SDK_SUCCESS_WITHOUT_ACTION_STATUS" if data else "EMPTY_RESPONSE_PAYLOAD"
        return response
    status = response.actionStatus
    d["operationStatusFieldPresent"] = has_enum_on_wire(data, 1, 1)
    d["operationStatusCode"] = status.result
    d["operationStatus"] = enum_label(status, "result")
    if status.HasField("result_reason"):
        d["resultReason"] = "REDACTED"
    if status.result == 0:
        d["successDecision"] = "EXPLICIT_ACTION_OK" if d["operationStatusFieldPresent"] else "ACTION_STATUS_DEFAULT_OK"
    else:
        d["successDecision"] = "EXPLICIT_ACTION_ERROR" if status.result == 1 else "UNKNOWN_ACTION_STATUS"
    return response


async def execute(request, session, private_key, diagnostics):
    boundary = FleetBoundary(session, request["vin"], request["waypoints"], diagnostics)
    api = TeslaFleetApi(boundary, access_token=request["bearer"][7:], server=ORIGIN,
                        charging_scope=False, energy_scope=False, partner_scope=False, user_scope=False)
    api.private_key = private_key
    api.vehicles.Signed = ObservedVehicle
    car = api.vehicles.createSigned(request["vin"])

    class CarServerObserver:
        @staticmethod
        def FromString(data):
            return observe_response(data, diagnostics)

    original = commands.Response
    commands.Response = CarServerObserver
    stage = "TESLA_COMMAND"
    error = None
    response = None
    try:
        result = await car.navigation_waypoints_request(request["waypoints"])
        success = isinstance(result.get("response"), dict) and result["response"].get("result")
        if success is True:
            response = {"result": True}
        else:
            error = "COMMAND_REJECTED"
        diagnostics["sdkReturnedError"] = False
    except (Exception, TeslaFleetError) as exc:
        diagnostics["sdkReturnedError"] = True
        status = diagnostics["teslaHttpStatus"]
        if isinstance(exc, InvalidTag):
            diagnostics.update(responseAuthenticated=False, successDecision="RESPONSE_AUTH_FAILED")
        if isinstance(exc, commands.SignedCommandResponseReplayed):
            diagnostics.update(responseAuthenticated=False, successDecision="RESPONSE_REPLAY_REJECTED")
        if isinstance(exc, (NotOnWhitelistFault, TeslaFleetMessageFaultUnknownKeyId)):
            error = "VIRTUAL_KEY_REQUIRED"
        elif isinstance(exc, TimeoutError) or status == 408:
            error = "COMMAND_TIMEOUT"
        elif status in (401, 403, 402, 421, 422, 429):
            error = {401:"REAUTH_REQUIRED",403:"PERMISSION_DENIED",402:"PAYMENT_REQUIRED",
                     421:"INCORRECT_REGION",422:"COMMAND_PROTOCOL_REQUIRED",429:"TESLA_RATE_LIMIT"}[status]
        elif diagnostics["signedActionRequestCount"]:
            error = "COMMAND_RESULT_UNKNOWN"
        else:
            error = "COMMAND_REJECTED"
    finally:
        commands.Response = original
    diagnostics["sessionEstablished"] = car._sessions[INFOTAINMENT].ready
    attempted = diagnostics["signedActionRequestCount"] == 1
    if not attempted:
        stage = "VCP_SESSION"
    if attempted and diagnostics["responsePayloadBytes"] == 0 and response and diagnostics["responseDecoded"] is None:
        diagnostics["successDecision"] = "EMPTY_RESPONSE_PAYLOAD"
    outcome = {"signedCommandAttempted": attempted, "vcpDiagnostics": diagnostics}
    if diagnostics["teslaHttpStatus"] is not None:
        outcome["teslaHttpStatus"] = diagnostics["teslaHttpStatus"]
    if error:
        diagnostics.update(failureStage=stage, sdkErrorCode=error)
        outcome.update(error=error, failureStage=stage)
    elif response:
        outcome["response"] = response
    return outcome


def valid_request(request):
    profile = request.get("profile")
    if profile not in PROFILES or not VIN.fullmatch(request.get("vin", "")):
        return False
    ids = request.get("waypoints", "").split(",")
    bearer = request.get("bearer", "")
    return 1 <= len(ids) <= 16 and all(PLACE.fullmatch(item) for item in ids) and bearer.startswith("Bearer ") and 7 < len(bearer) <= 8192


async def main():
    logging.disable(logging.CRITICAL)
    try:
        request = json.loads(sys.stdin.buffer.read(24000))
        profile = request.get("profile")
        if not valid_request(request):
            return {"error":"PROXY_INVALID_REQUEST","failureStage":"PROXY","signedCommandAttempted":False}
        if (version("tesla-fleet-api"), version("tesla-protocol"), version("protobuf")) != (profile, PROFILES[profile], "7.36.2"):
            return {"error":"PROXY_INVALID_REQUEST","failureStage":"PROXY","signedCommandAttempted":False}
        with open(request["key_file"], "rb") as key_file:
            private_key = serialization.load_pem_private_key(key_file.read(16384), password=None)
        if not isinstance(private_key, ec.EllipticCurvePrivateKey) or not isinstance(private_key.curve, ec.SECP256R1):
            raise ValueError("invalid command key")
    except (KeyError, ValueError, TypeError, OSError):
        return {"error":"PROXY_KEY_INVALID","failureStage":"PROXY","signedCommandAttempted":False}
    d = new_diagnostics(profile)
    async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=8), trust_env=False) as session:
        return await execute(request, session, private_key, d)


if __name__ == "__main__":
    print(json.dumps(asyncio.run(main()), ensure_ascii=True, separators=(",", ":")), flush=True)
