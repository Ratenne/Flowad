package main

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/teslamotors/vehicle-command/pkg/protocol"
	carserver "github.com/teslamotors/vehicle-command/pkg/protocol/protobuf/carserver"
	"github.com/teslamotors/vehicle-command/pkg/protocol/protobuf/signatures"
	universal "github.com/teslamotors/vehicle-command/pkg/protocol/protobuf/universalmessage"
	"google.golang.org/protobuf/proto"
)

const sampleVIN = "5YJ3E1EA0KF000001"
const samplePath = "/api/1/vehicles/" + sampleVIN + "/command/navigation_waypoints_request"
const sampleOrder = "refId:TestGooglePlaceB,refId:TestGooglePlaceA"

func testSigner() *service {
	return &service{key: bytes.Repeat([]byte{7}, 32), instance: strings.Repeat("a", 43), keyStatus: "READY",
		nonces: make(map[string]time.Time), slots: make(chan struct{}, 1)}
}
func testRequest(s *service, method, path, body, nonce, instance string) *http.Request {
	r := httptest.NewRequest(method, path, strings.NewReader(body))
	timestamp := fmt.Sprint(time.Now().Unix())
	bearer := ""
	if method == "POST" {
		bearer = "Bearer mock-oauth"
		r.Header.Set("Authorization", bearer)
	}
	r.Header.Set("X-Flowad-Time", timestamp)
	r.Header.Set("X-Flowad-Nonce", nonce)
	r.Header.Set("X-Flowad-Instance", instance)
	proof := strings.Join([]string{"v1", method, path, timestamp, nonce, instance, digest([]byte(body)), digest([]byte(bearer))}, "\n")
	r.Header.Set("X-Flowad-Signature", base64.RawURLEncoding.EncodeToString(s.mac(proof)))
	return r
}
func serve(s *service, r *http.Request) *httptest.ResponseRecorder {
	w := httptest.NewRecorder()
	s.ServeHTTP(w, r)
	return w
}
func TestAuthenticatedAllowlistAndReplay(t *testing.T) {
	s := testSigner()
	calls := 0
	s.send = func(_ context.Context, vin, bearer, waypoints string) result {
		calls++
		if vin != sampleVIN || bearer != "Bearer mock-oauth" || waypoints != sampleOrder {
			t.Fatal("proxy changed signed command input")
		}
		return result{Response: &commandResponse{Result: true}, SignedCommandAttempted: true}
	}
	body := `{"waypoints":"` + sampleOrder + `"}`
	nonce := strings.Repeat("b", 43)
	if w := serve(s, httptest.NewRequest("POST", samplePath, strings.NewReader(body))); w.Code != 403 {
		t.Fatal(w.Code)
	}
	tampered := testRequest(s, "POST", samplePath, body, nonce, s.instance)
	tampered.Body = io.NopCloser(strings.NewReader(`{"waypoints":"refId:OtherPlaceCode"}`))
	if w := serve(s, tampered); w.Code != 403 {
		t.Fatal(w.Code)
	}
	changedToken := testRequest(s, "POST", samplePath, body, nonce, s.instance)
	changedToken.Header.Set("Authorization", "Bearer another-token")
	if w := serve(s, changedToken); w.Code != 403 {
		t.Fatal(w.Code)
	}
	if w := serve(s, testRequest(s, "POST", strings.Replace(samplePath, command, "door_unlock", 1), body, nonce, s.instance)); w.Code != 404 {
		t.Fatal(w.Code)
	}
	if w := serve(s, testRequest(s, "POST", samplePath, body, nonce, s.instance)); w.Code != 200 {
		t.Fatal(w.Code)
	}
	if w := serve(s, testRequest(s, "POST", samplePath, body, nonce, s.instance)); w.Code != 403 || !strings.Contains(w.Body.String(), "PROXY_REPLAY") {
		t.Fatal(w.Code)
	}
	oldInstance := testRequest(s, "POST", samplePath, body, strings.Repeat("c", 43), s.instance)
	s.instance = strings.Repeat("d", 43)
	if w := serve(s, oldInstance); w.Code != 403 {
		t.Fatal(w.Code)
	}
	if calls != 1 {
		t.Fatalf("sent %d actions", calls)
	}
}
func TestHealthAndCapabilitiesDoNotSend(t *testing.T) {
	s := testSigner()
	s.keyStatus = "PROXY_KEY_MISSING"
	if w := serve(s, httptest.NewRequest("GET", "/healthz", nil)); w.Code != 200 {
		t.Fatal(w.Code)
	}
	if w := serve(s, httptest.NewRequest("GET", "/readyz", nil)); w.Code != 503 {
		t.Fatal(w.Code)
	}
	if w := serve(s, httptest.NewRequest("GET", "/capabilities", nil)); w.Code != 403 {
		t.Fatal(w.Code)
	}
	nonce := strings.Repeat("n", 43)
	w := serve(s, testRequest(s, "GET", "/capabilities", "", nonce, ""))
	proof := strings.Join([]string{"capability-v1", nonce, s.instance, build, sdkCommit, command, "PROXY_KEY_MISSING"}, "\n")
	expected := base64.RawURLEncoding.EncodeToString(s.mac(proof))
	if w.Code != 200 || !strings.Contains(w.Body.String(), expected) {
		t.Fatal("capability proof missing")
	}
}
func TestParseWaypoints(t *testing.T) {
	for _, value := range []string{`{}`, `{"waypoints":"refId:TestGooglePlaceB","wake":true}`,
		`{"waypoints":"refId:TestGooglePlaceB,other:TestGooglePlaceA"}`, `{"waypoints":"refId:TooShort"}`} {
		if _, err := parseWaypoints([]byte(value)); err == nil {
			t.Fatal("unexpected input accepted")
		}
	}
}
func TestPairedPublicKeyFingerprint(t *testing.T) {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	der, err := x509.MarshalECPrivateKey(key)
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "mock.pem")
	if err := os.WriteFile(path, pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: der}), 0600); err != nil {
		t.Fatal(err)
	}
	pub, err := x509.MarshalPKIXPublicKey(&key.PublicKey)
	if err != nil {
		t.Fatal(err)
	}
	fingerprint := sha256.Sum256(pub)
	if _, status := loadKey(path, hex.EncodeToString(fingerprint[:])); status != "READY" {
		t.Fatal(status)
	}
	if _, status := loadKey(path, strings.Repeat("0", 64)); status != "PROXY_KEY_MISMATCH" {
		t.Fatal(status)
	}
}

type roundTrip func(*http.Request) (*http.Response, error)

func (f roundTrip) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }
func TestSignedFleetConnectorSendsActionOnce(t *testing.T) {
	// This unit test exercises the PR's generated field 90 and the Fleet
	// connector. The pinned SDK suite separately verifies actual VCP signing.
	action := &carserver.Action{ActionMsg: &carserver.Action_VehicleAction{VehicleAction: &carserver.VehicleAction{
		VehicleActionMsg: &carserver.VehicleAction_NavigationWaypointsRequest{NavigationWaypointsRequest: &carserver.NavigationWaypointsRequest{Waypoints: sampleOrder}},
	}}}
	payload, err := proto.Marshal(action)
	if err != nil {
		t.Fatal(err)
	}
	packet, err := proto.Marshal(&universal.RoutableMessage{
		Payload:    &universal.RoutableMessage_ProtobufMessageAsBytes{ProtobufMessageAsBytes: payload},
		SubSigData: &universal.RoutableMessage_SignatureData{SignatureData: &signatures.SignatureData{}},
	})
	if err != nil {
		t.Fatal(err)
	}
	calls := 0
	c := &fleetConnector{vin: sampleVIN, bearer: "Bearer mock-oauth", inbox: make(chan []byte, 1), client: &http.Client{Transport: roundTrip(func(r *http.Request) (*http.Response, error) {
		calls++
		if r.URL.String() != fleetOrigin+"/api/1/vehicles/"+sampleVIN+"/signed_command" {
			t.Fatal("unexpected fleet endpoint")
		}
		var input struct {
			Bytes []byte `json:"routable_message"`
		}
		if json.NewDecoder(r.Body).Decode(&input) != nil {
			t.Fatal("cannot decode Fleet envelope")
		}
		var decodedPacket universal.RoutableMessage
		var decodedCommand carserver.Action
		if proto.Unmarshal(input.Bytes, &decodedPacket) != nil || proto.Unmarshal(decodedPacket.GetProtobufMessageAsBytes(), &decodedCommand) != nil ||
			decodedCommand.GetVehicleAction().GetNavigationWaypointsRequest().GetWaypoints() != sampleOrder {
			t.Fatal("mismatched protobuf")
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(`{"response":"AA=="}`))}, nil
	})}}
	if err := c.Send(context.Background(), packet); err != nil {
		t.Fatal(err)
	}
	if err := c.Send(context.Background(), packet); !protocol.MayHaveSucceeded(err) || calls != 1 {
		t.Fatal("action was retried")
	}
	if res := normalized(protocol.ErrKeyNotPaired, false, 200, "VCP_SESSION"); res.Error != "VIRTUAL_KEY_REQUIRED" {
		t.Fatal(res)
	}
	if res := normalized(protocol.NewError("generic forbidden", false, false), true, 403, "TESLA_COMMAND"); res.Error != "PERMISSION_DENIED" {
		t.Fatal(res)
	}
}

func TestExperimentRoutesKeepRawBodyAndProductionPlaceOnly(t *testing.T) {
	s := testSigner()
	s.experimental = true
	expected := `대구 동구 동대구로 550, 대구 중구 국채보상로 670 "동문"`
	payload, _ := json.Marshal(map[string]string{"waypoints": expected})
	customCalls, referenceCalls, pythonCalls := 0, 0, 0
	s.send = func(_ context.Context, _, _, wire string) result {
		customCalls++
		if wire != expected {
			t.Fatal("custom changed raw UTF-8")
		}
		return result{}
	}
	s.reference = func(_ context.Context, _, _ string, body []byte) result {
		referenceCalls++
		if !bytes.Equal(payload, body) {
			t.Fatal("reference changed body")
		}
		return result{}
	}
	s.python = map[string]sender{"1.24.0": func(_ context.Context, _, _, _ string) result {
		pythonCalls++
		return result{}
	}}
	tests := []struct {
		prefix, body string
		status       int
	}{
		{"", string(payload), 400},
		{"/trial/raw_address", string(payload), 200},
		{"/reference/trial/raw_waypoints", string(payload), 200},
		{"/trial/raw_coordinates", `{"waypoints":"91,128,35,128"}`, 400},
		{"/trial/raw_waypoints", `{"waypoints":"a\u0000b"}`, 400},
		{"/python/1.24.0/trial/raw_waypoints", string(payload), 404},
		{"/python/1.24.0", string(payload), 400},
		{"/python/1.24.0", `{"waypoints":"` + sampleOrder + `"}`, 200},
		{"/python/1.25.0", `{"waypoints":"` + sampleOrder + `"}`, 404},
	}
	for i, tc := range tests {
		req := testRequest(s, "POST", tc.prefix+samplePath, tc.body, strings.Repeat(string(rune('i'+i)), 43), s.instance)
		if w := serve(s, req); w.Code != tc.status {
			t.Fatalf("%s returned %d, want %d", tc.prefix, w.Code, tc.status)
		}
	}
	if customCalls != 1 || referenceCalls != 1 || pythonCalls != 1 {
		t.Fatal("bad implementation dispatch counts")
	}
	if got, err := parseWaypointsFormat([]byte(`{"waypoints":"+35.001, 128.1;35.0,128.2"}`), "RAW_COORDINATES"); err != nil || got != "+35.001, 128.1;35.0,128.2" {
		t.Fatal("coordinate string changed")
	}
}
