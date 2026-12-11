"""Preview or send one signed WAYPOINTS trial case against a parked Tesla."""

import argparse
import asyncio
import json
import logging
import os
from pathlib import Path


TEST_CASES = {
    "CASE_1_LANDMARK_SINGLE": {
        "waypoints": "refId:ChIJ4924d66ifDUR3iJ8r08f0E8",
    },
    "CASE_2_WITH_TRIP_PLAN": {
        "waypoints": "refId:ChIJ4924d66ifDUR3iJ8r08f0E8,refId:ChIJ_x5G5sGaezUR5b5r8c8X0E8",
        "trip_plan_options": {"destination_start_soe": 80, "destination_arrival_soe": 50},
    },
    "CASE_3_COORDINATE_REFID": {
        "waypoints": "refId:37.554599,126.971647,refId:37.460191,126.440696",
    },
}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("case", choices=TEST_CASES)
    parser.add_argument("--waypoints", help="Override the case's WAYPOINTS string")
    parser.add_argument("--send", action="store_true",
                        help="Send once to the selected parked vehicle and allow route replacement")
    args = parser.parse_args()
    payload = TEST_CASES[args.case].copy()
    if args.waypoints is not None:
        payload["waypoints"] = args.waypoints
    print(json.dumps({"case": args.case, "request": payload}), flush=True)
    if not args.send:
        return 0

    names = ("TESLA_ACCESS_TOKEN", "TESLA_VIN", "TESLA_PRIVATE_KEY_PATH")
    if missing := [name for name in names if not os.getenv(name)]:
        parser.error("Set " + ", ".join(missing) + " before sending")
    logging.disable(logging.CRITICAL)
    try:
        from simulator_python import execute

        config = json.loads(Path(__file__).with_name("config").joinpath("live.json").read_text())
        result = asyncio.run(execute({
            **payload,
            "environment": "LIVE",
            "origin": config["fleetApiOrigin"],
            "live_origin": config["fleetApiOrigin"],
            "timeout_ms": config["vcpRequestTimeoutMs"],
            "sdk_version": config["expectedPythonSdkVersion"],
            "vin": os.environ["TESLA_VIN"],
            "bearer": "Bearer " + os.environ["TESLA_ACCESS_TOKEN"],
            "key_file": os.environ["TESLA_PRIVATE_KEY_PATH"],
        }))
    except Exception:
        result = {"error": "LOCAL_SETUP_FAILED"}
    result["vehicleNavigationStatus"] = "VEHICLE_NAVIGATION_NOT_CONFIRMED"
    print(json.dumps(result))
    return 0 if result.get("response", {}).get("result") is True else 1


if __name__ == "__main__":
    raise SystemExit(main())
