package main

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"os"
	"os/exec"
)

func newPythonSender(c configuration, keyFile, version string) sender {
	python := os.Getenv("TESLA_SIMULATOR_PYTHON_BIN")
	script := os.Getenv("TESLA_SIMULATOR_PYTHON_SCRIPT")
	if python == "" {
		python = "/opt/venv/" + version + "/bin/python"
	}
	if script == "" {
		script = "/opt/flowad/simulator_python.py"
	}
	return func(ctx context.Context, vin, bearer string, request waypointRequest) result {
		input, _ := json.Marshal(map[string]any{"vin": vin, "bearer": bearer, "waypoints": request.Waypoints, "trip_plan_options": request.TripPlan, "key_file": keyFile,
			"environment": c.Environment, "live_origin": profile("live").FleetAPIOrigin, "origin": c.FleetAPIOrigin, "timeout_ms": c.VCPRequestTimeoutMs, "sdk_version": c.ExpectedPythonSdkVersion})
		process := exec.CommandContext(ctx, python, "-I", script)
		process.Env = []string{"PYTHONUNBUFFERED=1"}
		process.Stdin = bytes.NewReader(input)
		process.Stderr = io.Discard
		out, err := process.Output()
		var reply result
		if err != nil || len(out) > 4000 || json.Unmarshal(out, &reply) != nil {
			return result{Error: "COMMAND_RESULT_UNKNOWN", FailureStage: "TESLA_COMMAND"}
		}
		return reply
	}
}
