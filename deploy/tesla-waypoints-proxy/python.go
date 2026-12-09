package main

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"path/filepath"
)

var pythonProtocols = map[string]string{"1.24.0": "6.3.0", "1.25.0": "6.3.2"}

func pythonIdentity(version string) string {
	return "tesla-fleet-api@" + version + "@" + pythonProtocols[version] + "@7.36.2"
}

func loadPythonProfiles(keyFile string) map[string]sender {
	profiles := make(map[string]sender)
	for version := range pythonProtocols {
		python := filepath.Join("/opt/python", version, "bin", "python")
		if _, err := os.Stat(python); err == nil {
			profiles[version] = newPythonSender(python, version, keyFile)
		}
	}
	return profiles
}

func newPythonSender(python, version, keyFile string) sender {
	// One isolated subprocess, no public listener, OAuth renewal, or cached
	// session. The bearer and VIN travel over stdin only.
	return func(ctx context.Context, vin, bearer, wire string) result {
		request, _ := json.Marshal(map[string]string{"vin": vin, "bearer": bearer, "waypoints": wire, "key_file": keyFile, "profile": version})
		process := exec.CommandContext(ctx, python, "-I", "/opt/flowad/python_reference.py")
		process.Env = []string{"PYTHONUNBUFFERED=1"}
		process.Stdin = bytes.NewReader(request)
		process.Stderr = io.Discard
		var output bytes.Buffer
		process.Stdout = &output
		var reply result
		if err := process.Run(); err != nil || output.Len() > 6500 || json.Unmarshal(output.Bytes(), &reply) != nil {
			// The parent cannot know whether the child reached Fleet. Preserve
			// the unresolved state after an interrupted child.
			return result{UnobservedAction: true}
		}
		if reply.VCPDiagnostics == nil {
			if reply.FailureStage == "PROXY" && (reply.Error == "PROXY_KEY_INVALID" || reply.Error == "PROXY_INVALID_REQUEST") && !reply.SignedCommandAttempted {
				return reply
			}
			return result{UnobservedAction: true}
		}
		if reply.VCPDiagnostics.SDKVersion != version {
			return result{UnobservedAction: true}
		}
		return reply
	}
}
