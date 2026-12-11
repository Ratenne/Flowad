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
	s.send = func(_ context.Context, vin, bearer string, request waypointRequest) result {
		calls++
		if vin != sampleVIN || bearer != "Bearer mock-oauth" || request.Waypoints != sampleOrder || request.TripPlan != nil {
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
func TestParseVCPTrialRequests(t *testing.T) {
	const coordinateBody = `{"waypoints":"refId:37.554599,126.971647,refId:37.460191,126.440696","format":"COORDINATE_REFIDS"}`
	req, err := parseWaypointRequest([]byte(coordinateBody), false, true)
	if err != nil || req.Waypoints != "refId:37.554599,126.971647,refId:37.460191,126.440696" || req.TripPlan != nil {
		t.Fatalf("coordinate refIds not preserved: %v", err)
	}
	const tripBody = `{"waypoints":"refId:TestGooglePlaceA,refId:TestGooglePlaceB","trip_plan_options":{"destination_start_soe":80,"destination_arrival_soe":50}}`
	req, err = parseWaypointRequest([]byte(tripBody), false, true)
	if err != nil || req.TripPlan == nil || *req.TripPlan != (tripPlanOptions{StartSOE: 80, ArrivalSOE: 50}) {
		t.Fatalf("trip plan not preserved: %v", err)
	}
	for _, body := range []string{coordinateBody, tripBody} {
		if _, err := parseWaypoints([]byte(body)); err == nil {
			t.Fatal("legacy parser accepted a trial request")
		}
	}
	for _, body := range []string{
		strings.Replace(coordinateBody, "37.554599", "91", 1),
		strings.Replace(coordinateBody, ",refId:", ",", 1),
		strings.Replace(tripBody, ":80", ":101", 1),
		strings.Replace(tripBody, ",refId:TestGooglePlaceB", "", 1),
	} {
		if _, err := parseWaypointRequest([]byte(body), true, true); err == nil {
			t.Fatal("accepted invalid trial request")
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
	c := &fleetConnector{origin: profile("live").FleetAPIOrigin, vin: sampleVIN, bearer: "Bearer mock-oauth", inbox: make(chan []byte, 1), client: &http.Client{Transport: roundTrip(func(r *http.Request) (*http.Response, error) {
		calls++
		if r.URL.String() != profile("live").FleetAPIOrigin+"/api/1/vehicles/"+sampleVIN+"/signed_command" {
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
