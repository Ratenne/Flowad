package main

import (
	"embed"
	"encoding/json"
	"errors"
	"net/url"
	"os"
	"slices"
	"strings"
)

//go:embed config/live.json config/simulator.json
var profiles embed.FS

type configuration struct {
	Environment                  string
	FleetAPIOrigin               string
	OAuthAudience                string
	ExpectedProxyBuild           string
	ExpectedReferenceBuild       string
	ExpectedPythonBuild          string
	ExpectedPythonSdkVersion     string
	PythonSDKVersions            map[string]string
	ExpectedSDKCommit            string
	ExpectedPublicKeyFingerprint string
	VCPRequestTimeoutMs          int
	VCPCommandTimeoutMs          int
	TLSHandshakeTimeoutMs        int
	AllowRealVehicleCommands     bool
	AllowTeslaUpstream           bool
	SimulatorEnabled             bool
	AllowedUpstreamOrigins       []string
}

func profile(name string) configuration {
	raw, err := profiles.ReadFile("config/" + name + ".json")
	if err != nil {
		panic(err)
	}
	var c configuration
	if err := json.Unmarshal(raw, &c); err != nil {
		panic(err)
	}
	return c
}

func startupConfig() (configuration, error) {
	name, configured := os.LookupEnv("TESLA_ENVIRONMENT")
	if !configured {
		name = "LIVE"
	}
	switch name {
	case "LIVE":
		c := profile("live")
		return c, c.validateFleetOrigin()
	case "SIMULATOR":
		c := profile("simulator")
		for _, name := range []string{"TESLA_VCP_KEY_FILE", "TESLA_VCP_PUBLIC_KEY_SHA256", "TESLA_WAYPOINTS_PROXY_AUTH_SECRET"} {
			if _, exists := os.LookupEnv(name); exists {
				return c, errors.New("LIVE credentials configured in SIMULATOR")
			}
		}
		if override := os.Getenv("TESLA_SIMULATOR_FLEET_ORIGIN"); override != "" {
			c.FleetAPIOrigin = override
		}
		return c, c.validateFleetOrigin()
	default:
		return configuration{}, errors.New("unknown Tesla environment")
	}
}

func (c configuration) validateFleetOrigin() error {
	u, err := url.Parse(c.FleetAPIOrigin)
	if err != nil || u.Host == "" || u.User != nil || c.FleetAPIOrigin != u.Scheme+"://"+u.Host || !slices.Contains(c.AllowedUpstreamOrigins, c.FleetAPIOrigin) {
		return errors.New("Fleet origin is outside the profile allowlist")
	}
	if c.Environment == "LIVE" && c.AllowTeslaUpstream && c.AllowRealVehicleCommands && !c.SimulatorEnabled && u.Scheme == "https" {
		return nil
	}
	if c.Environment == "SIMULATOR" && !c.AllowTeslaUpstream && !c.AllowRealVehicleCommands && c.SimulatorEnabled &&
		(u.Hostname() == "tesla-fleet" || u.Hostname() == "127.0.0.1") {
		return nil
	}
	return errors.New("Fleet origin conflicts with the Tesla environment")
}

const model3VIN = "SXMFLWAD000000001"
const modelYVIN = "SXMFLWAD000000002"

func virtualVIN(vin string) bool { return vin == model3VIN || vin == modelYVIN }
func virtualBearer(bearer string) bool {
	return strings.HasPrefix(bearer, "Bearer sim-access-") && opaque.MatchString(strings.TrimPrefix(bearer, "Bearer sim-access-"))
}
