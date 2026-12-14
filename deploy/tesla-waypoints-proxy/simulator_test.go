package main

import (
	"bytes"
	"context"
	"crypto/ecdh"
	"crypto/rand"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/teslamotors/vehicle-command/pkg/protocol"
	car "github.com/teslamotors/vehicle-command/pkg/protocol/protobuf/carserver"
	vcp "github.com/teslamotors/vehicle-command/pkg/protocol/protobuf/universalmessage"
	"google.golang.org/protobuf/proto"
)

func TestSimulatorUsesRealSDKAndRejectsReplayedOrAlteredCommands(t *testing.T) {
	t.Run("legacy", func(t *testing.T) { testSimulatorSDK(t, "") })
	t.Run("matrix", func(t *testing.T) { testSimulatorSDK(t, "T-02B") })
	t.Run("signed GPS", func(t *testing.T) { testSimulatorSDK(t, "T-06D") })
	t.Run("dedicated signed GPS", func(t *testing.T) { testSimulatorSDK(t, "T-06E") })
}

func testSimulatorSDK(t *testing.T, testCase string) {
	signerKey, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	signer := protocol.UnmarshalECDHPrivateKey(signerKey.Bytes())
	vehicleKey, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	virtual := &fakeVehicle{VIN: model3VIN, Paired: true, State: "online", key: vehicleKey, sessions: make(map[vcp.Domain]*vehicleSession)}
	account := &fakeAccount{vehicles: map[string]*fakeVehicle{virtual.VIN: virtual}}
	account.rotate()
	fleet := &fakeFleet{accounts: []*fakeAccount{account}, key: signer.PublicBytes()}
	var captured []byte
	var captureMu sync.Mutex
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		_ = r.Body.Close()
		var input struct {
			Message []byte `json:"routable_message"`
		}
		var msg vcp.RoutableMessage
		if json.Unmarshal(raw, &input) == nil && proto.Unmarshal(input.Message, &msg) == nil && msg.GetSignatureData() != nil {
			captureMu.Lock()
			captured = bytes.Clone(input.Message)
			captureMu.Unlock()
		}
		r.Body = io.NopCloser(bytes.NewReader(raw))
		fleet.ServeHTTP(w, r)
	}))
	defer server.Close()
	config := profile("simulator")
	config.FleetAPIOrigin = server.URL
	const wire = "refId:FlowadFixturePalace,refId:FlowadFixtureNamsan"
	request := waypointRequest{Waypoints: wire, TripPlan: &tripPlanOptions{StartSOE: 80, ArrivalSOE: 50}, TestCase: testCase}
	destination := "refId:FlowadFixtureNamsan"
	if testCase == "T-06D" || testCase == "T-06E" {
		lat, lon, order := 37.5, -122.25, 0
		request = waypointRequest{TestCase: testCase, Latitude: &lat, Longitude: &lon, Order: &order}
		destination = "37.500000,-122.250000"
	}
	reply := newVCPSender(signer, config)(context.Background(), virtual.VIN, "Bearer "+account.access, request)
	fleet.mu.Lock()
	defer fleet.mu.Unlock()
	if reply.Response == nil || !reply.Response.Result || !reply.SignedCommandAttempted || !virtual.Trace.HMACVerified || virtual.Destination != destination || virtual.Count != 1 {
		t.Fatalf("SDK send did not complete %+v, navigation count %d", reply, virtual.Count)
	}
	if testCase != "" {
		d := reply.VCPDiagnostics.Decoded
		if d == nil || d.ActionStatus == nil || *d.ActionStatus != 0 || d.ResponseAuth != "VERIFIED" || reply.VCPDiagnostics.SignedActions != 1 {
			t.Fatalf("unexpected matrix response %+v", d)
		}
	}
	captureMu.Lock()
	original := bytes.Clone(captured)
	captureMu.Unlock()
	_, fault := virtual.handleVCP(original, signer.PublicBytes())
	if fault != "MESSAGEFAULT_ERROR_REPEATED_COUNTER" || virtual.Count != 1 {
		t.Fatalf("replay result %s", fault)
	}
	var message vcp.RoutableMessage
	if err := proto.Unmarshal(original, &message); err != nil {
		t.Fatal(err)
	}
	if testCase != "" {
		preview, err := marshalMatrixAction(request)
		if err != nil || !bytes.Equal(preview, message.GetProtobufMessageAsBytes()) {
			t.Fatal("signed navigation Action differs from preview")
		}
	}
	var action car.Action
	if err := proto.Unmarshal(message.GetProtobufMessageAsBytes(), &action); err != nil {
		t.Fatal(err)
	}
	if request.isSignedGPS() {
		if lat, lon, ok := decodeSimulatorGPS(action.GetVehicleAction().ProtoReflect().GetUnknown()); !ok || lat != 37.5 || lon != -122.25 {
			t.Fatal("signed action did not carry the approved GPS destination")
		}
	} else {
		nav := action.GetVehicleAction().GetNavigationWaypointsRequest()
		if nav.GetWaypoints() != wire || nav.GetTripPlanOptions().GetDestinationStartSoe() != 80 ||
			nav.GetTripPlanOptions().GetDestinationArrivalSoe() != 50 {
			t.Fatal("signed action did not carry the approved trip plan")
		}
	}
	session := virtual.sessions[vcp.Domain_DOMAIN_INFOTAINMENT]
	session.counter = 0
	for _, test := range []struct {
		name     string
		mutate   func(*vcp.RoutableMessage)
		expected string
	}{
		{"tampered payload", func(m *vcp.RoutableMessage) { m.GetProtobufMessageAsBytes()[0] ^= 1 }, "MESSAGEFAULT_ERROR_INVALID_SIGNATURE"},
		{"tampered epoch", func(m *vcp.RoutableMessage) { m.GetSignatureData().GetHMAC_PersonalizedData().Epoch[0] ^= 1 }, "MESSAGEFAULT_ERROR_INCORRECT_EPOCH"},
		{"expired", func(m *vcp.RoutableMessage) {
			m.GetSignatureData().GetHMAC_PersonalizedData().ExpiresAt = 0
			session.started = time.Now().Add(-time.Minute)
		}, "MESSAGEFAULT_ERROR_TIME_EXPIRED"},
	} {
		t.Run(test.name, func(t *testing.T) {
			changed := proto.Clone(&message).(*vcp.RoutableMessage)
			test.mutate(changed)
			raw, _ := proto.Marshal(changed)
			if _, fault := virtual.handleVCP(raw, signer.PublicBytes()); fault != test.expected || virtual.Count != 1 {
				t.Fatalf("unexpected vehicle result %s", fault)
			}
		})
	}
}

func TestSimulatorUpstreamAndRealCredentialGuards(t *testing.T) {
	t.Setenv("TESLA_ENVIRONMENT", "SIMULATOR")
	t.Setenv("TESLA_SIMULATOR_FLEET_ORIGIN", profile("live").FleetAPIOrigin)
	if _, err := startupConfig(); err == nil {
		t.Fatal("accepted live Fleet origin")
	}
	t.Setenv("TESLA_SIMULATOR_FLEET_ORIGIN", "http://127.0.0.1:8090")
	for _, name := range []string{"TESLA_VCP_KEY_FILE", "TESLA_VCP_PUBLIC_KEY_SHA256", "TESLA_WAYPOINTS_PROXY_AUTH_SECRET"} {
		t.Run(name, func(t *testing.T) {
			t.Setenv(name, "live-setting")
			if _, err := startupConfig(); err == nil {
				t.Fatal("accepted live credential config")
			}
		})
	}
	t.Setenv("TESLA_ENVIRONMENT", "broken")
	if _, err := startupConfig(); err == nil {
		t.Fatal("invalid environment fell through")
	}
	service := &fakeFleet{codes: make(map[string]fakeGrant), audience: profile("simulator").OAuthAudience}
	if _, code := sendFake(service, http.MethodGet, "/api/1/vehicles", "Bearer live-access", ""); code != 401 {
		t.Fatal("Fleet accepted a token from outside the simulator")
	}
	if _, code := sendFake(service, http.MethodPost, "/oauth/token", "", url.Values{"client_id": {"flowad-simulator"}, "grant_type": {"refresh_token"}, "refresh_token": {"live-refresh"}}.Encode()); code != 400 {
		t.Fatal("Fleet accepted a refresh token from outside the simulator")
	}
}

func sendFake(fleet http.Handler, method, path, bearer, body string) ([]byte, int) {
	w := httptest.NewRecorder()
	r := httptest.NewRequest(method, path, strings.NewReader(body))
	r.Header.Set("Authorization", bearer)
	r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	fleet.ServeHTTP(w, r)
	return w.Body.Bytes(), w.Code
}
