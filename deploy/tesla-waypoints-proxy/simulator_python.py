"""Maps2Tesla reference adapter. SDK serialization and signature logic are unchanged."""
import asyncio
import base64
from contextlib import asynccontextmanager
from importlib.metadata import version
import json
import logging
import re
import sys
from urllib.parse import urlsplit

import aiohttp
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec
from tesla_fleet_api.exceptions import (
    NotOnWhitelistFault, TeslaFleetError, TeslaFleetMessageFaultUnknownKeyId,
)
from tesla_fleet_api.tesla.fleet import TeslaFleetApi
from tesla_protocol.command.universal_message_pb2 import Domain, RoutableMessage


class FleetBoundary:
    def __init__(self, session, url):
        self.session = session
        self.url = url
        self.attempted = False
        self.status = None

    @asynccontextmanager
    async def request(self, method, url, **kwargs):
        if str(method) != "POST" or str(url) != self.url:
            raise ValueError("unexpected simulator Fleet endpoint")
        message = RoutableMessage.FromString(
            base64.b64decode(kwargs["json"]["routable_message"], validate=True)
        )
        if message.to_destination.domain != Domain.DOMAIN_INFOTAINMENT:
            raise ValueError("unexpected domain")
        if not message.HasField("session_info_request"):
            if self.attempted or not message.signature_data.HasField("HMAC_Personalized_data"):
                raise ValueError("signed action already attempted or unsigned")
            self.attempted = True
        async with self.session.request(method, url, allow_redirects=False, **kwargs) as response:
            self.status = response.status
            yield response


async def execute(req):
    origin = urlsplit(req["origin"])
    vin, bearer = req["vin"], req["bearer"]
    if (origin.scheme != "http" or origin.hostname not in ("tesla-fleet", "127.0.0.1")
            or origin.username or origin.path or origin.query or origin.fragment
            or vin not in ("SXMFLWAD000000001", "SXMFLWAD000000002")
            or not re.fullmatch(r"Bearer sim-access-[A-Za-z0-9_-]{43}", bearer)):
        raise ValueError("invalid simulator binding")
    installed = "@".join(version(name) for name in ("tesla-fleet-api", "tesla-protocol", "protobuf"))
    if installed != req["sdk_version"]:
        raise ValueError("unexpected SDK versions")
    with open(req["key_file"], "rb") as source:
        raw = source.read(16384)
    if not raw.startswith(b"-----BEGIN FLOWAD SIMULATOR P256 PRIVATE KEY-----\n"):
        raise ValueError("simulator key has no test envelope")
    key = serialization.load_pem_private_key(raw.replace(b"FLOWAD SIMULATOR P256 PRIVATE KEY", b"PRIVATE KEY"), None)
    if not isinstance(key, ec.EllipticCurvePrivateKey) or not isinstance(key.curve, ec.SECP256R1):
        raise ValueError("invalid simulator key")
    timeout = aiohttp.ClientTimeout(total=req["timeout_ms"] / 1000)
    async with aiohttp.ClientSession(timeout=timeout, trust_env=False) as session:
        boundary = FleetBoundary(session, f"{req['origin']}/api/1/vehicles/{vin}/signed_command")
        api = TeslaFleetApi(boundary, access_token=bearer[7:], server=req["origin"],
                            charging_scope=False, energy_scope=False, partner_scope=False, user_scope=False)
        api.private_key = key
        car = api.vehicles.createSigned(vin)
        error = None
        try:
            response = await car.navigation_waypoints_request(req["waypoints"])
            if response.get("response", {}).get("result") is not True:
                error = "COMMAND_REJECTED"
        except (NotOnWhitelistFault, TeslaFleetMessageFaultUnknownKeyId):
            error = "VIRTUAL_KEY_REQUIRED"
        except TimeoutError:
            error = "COMMAND_TIMEOUT"
        except (Exception, TeslaFleetError):
            error = {401: "REAUTH_REQUIRED", 403: "PERMISSION_DENIED", 429: "TESLA_RATE_LIMIT"}.get(
                boundary.status, "COMMAND_RESULT_UNKNOWN" if boundary.attempted else "COMMAND_REJECTED"
            )
        result = {"signedCommandAttempted": boundary.attempted}
        if boundary.status is not None:
            result["teslaHttpStatus"] = boundary.status
        if error:
            result.update(error=error, failureStage="TESLA_COMMAND" if boundary.attempted else "VCP_SESSION")
        elif boundary.attempted:
            result["response"] = {"result": True}
        else:
            result.update(error="COMMAND_REJECTED", failureStage="PROXY")
        return result


if __name__ == "__main__":
    logging.disable(logging.CRITICAL)
    try:
        request = json.loads(sys.stdin.buffer.read(24000))
        reply = asyncio.run(execute(request))
    except (Exception, TeslaFleetError):
        reply = {"error": "PROXY_INVALID_REQUEST", "failureStage": "PROXY", "signedCommandAttempted": False}
    print(json.dumps(reply, separators=(",", ":")))
