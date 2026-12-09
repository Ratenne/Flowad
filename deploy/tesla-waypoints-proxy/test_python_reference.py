"""Tests exercise the real SDK down to its HTTP request using synthetic Fleet replies."""
import asyncio
import base64
from contextlib import asynccontextmanager
import hashlib
import hmac
from importlib.metadata import version
import json
from pathlib import Path
import unittest

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec
from tesla_protocol.command.signatures_pb2 import SessionInfo, SignatureType, Tag
from tesla_protocol.command.universal_message_pb2 import OperationStatus_E, RoutableMessage

from python_reference import execute, INFOTAINMENT, new_diagnostics, observe_response, valid_request

VIN = "5YJ3E1EA0KF000001"
ORDER = "refId:TestGooglePlaceB,refId:TestGooglePlaceA"
PROFILE = version("tesla-fleet-api")
REQUEST = {"vin":VIN,"bearer":"Bearer fixture-token-only","waypoints":ORDER,"profile":PROFILE}


class MockResponse:
    ok = True
    status = 200
    content_type = "application/json"
    headers = {}

    def __init__(self, url, reply):
        self.url = url
        self.body = {"response": base64.b64encode(reply.SerializeToString()).decode()}

    async def json(self):
        return self.body


class MockFleet:
    def __init__(self, wait=False):
        self.calls = 0
        self.wait = wait
        self.key = ec.generate_private_key(ec.SECP256R1())

    @asynccontextmanager
    async def request(self, method, url, **options):
        assert str(method) == "POST" and url.endswith(f"/{VIN}/signed_command")
        assert options["allow_redirects"] is False
        assert options["headers"]["Authorization"] == REQUEST["bearer"]
        self.calls += 1
        msg = RoutableMessage.FromString(base64.b64decode(options["json"]["routable_message"]))
        reply = RoutableMessage(request_uuid=msg.uuid)
        reply.from_destination.domain = INFOTAINMENT
        if msg.HasField("session_info_request"):
            remote_pub = ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), msg.session_info_request.public_key)
            shared_key = hashlib.sha1(self.key.exchange(ec.ECDH(), remote_pub)).digest()[:16]
            tag_key = hmac.digest(shared_key, b"session info", "sha256")
            public_bytes = self.key.public_key().public_bytes(serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint)
            reply.session_info = SessionInfo(publicKey=public_bytes, epoch=b"\x01"*16, clock_time=123).SerializeToString()
            meta = bytes([Tag.TAG_SIGNATURE_TYPE, 1, SignatureType.SIGNATURE_TYPE_HMAC,
                          Tag.TAG_PERSONALIZATION, 17, *VIN.encode(), Tag.TAG_CHALLENGE,
                          len(msg.uuid), *msg.uuid, Tag.TAG_END])
            reply.signature_data.session_info_tag.tag = hmac.digest(tag_key, meta+reply.session_info, "sha256")
        elif self.wait:
            reply.signedMessageStatus.operation_status = OperationStatus_E.OPERATIONSTATUS_WAIT
        else:
            reply.protobuf_message_as_bytes = b"\x0a\x00"
        yield MockResponse(url, reply)


class ReferenceTests(unittest.TestCase):
    def test_place_only_and_profiles(self):
        self.assertTrue(valid_request(REQUEST))
        for invalid in ("35.3,128.2,35.7,128.7","서울역,부산역","refId:TestGooglePlaceB\n"):
            self.assertFalse(valid_request({**REQUEST,"waypoints":invalid}))
        self.assertFalse(valid_request({**REQUEST,"profile":"latest"}))

    def test_actual_sdk_fleet_route_and_carserver_payload(self):
        fleet = MockFleet()
        d = new_diagnostics(PROFILE)
        reply = asyncio.run(execute(REQUEST,fleet,ec.generate_private_key(ec.SECP256R1()),d))
        self.assertEqual(fleet.calls,2)
        self.assertEqual(reply["response"],{"result":True})
        expected = json.loads(Path(__file__).with_name("payload_fixture.json").read_text())
        self.assertEqual(d["commandPayloadSha256"],expected["sha256"])
        self.assertEqual(d["commandPayloadBytes"],expected["bytes"])
        self.assertEqual(d["commandFieldNumber"],90)
        self.assertEqual(d["commandDomain"],"DOMAIN_INFOTAINMENT")
        self.assertEqual(d["requestFlags"],0)
        self.assertFalse(d["encryptResponseRequested"])
        self.assertFalse(d["tripPlanOptionsPresent"])
        self.assertEqual(d["requestAuthMethod"],"HMAC")
        self.assertTrue(d["sessionEstablished"])
        self.assertEqual(d["sessionRequestCount"],1)
        self.assertEqual(d["signedActionRequestCount"],1)
        self.assertEqual(d["successDecision"],"ACTION_STATUS_DEFAULT_OK")
        self.assertFalse(d["responseAuthenticated"])
        self.assertTrue(d["responseCorrelationMatched"])
        encoded=json.dumps(reply)
        for secret in (VIN,REQUEST["bearer"],ORDER):
            self.assertNotIn(secret,encoded)

    def test_sdk_wait_retry_stops_at_fleet_boundary(self):
        fleet=MockFleet(wait=True)
        d=new_diagnostics(PROFILE)
        reply=asyncio.run(execute(REQUEST,fleet,ec.generate_private_key(ec.SECP256R1()),d))
        self.assertEqual(fleet.calls,2)
        self.assertEqual(d["signedActionRequestCount"],1)
        self.assertEqual(reply["error"],"COMMAND_RESULT_UNKNOWN")

    def test_explicit_enum_zero_and_unknown_wire_fields(self):
        d=new_diagnostics(PROFILE)
        observe_response(b"\x0a\x02\x08\x00\xa0\x06\x01\xa0\x06\x02",d)
        self.assertTrue(d["operationStatusFieldPresent"])
        self.assertEqual(d["successDecision"],"EXPLICIT_ACTION_OK")
        self.assertEqual(d["unknownFieldCount"],2)
        self.assertEqual(d["unknownFieldBytes"],6)
        self.assertEqual(d["unknownFieldNumbers"],[100])


if __name__ == "__main__":
    unittest.main()
