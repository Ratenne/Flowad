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

func TestVCPDiagnosticsAndExtendedBindings(t *testing.T) {
	// Verify operationStatus and messageFault decoding from RoutableMessage
	rawReply, err := proto.Marshal(&universal.RoutableMessage{
		SignedMessageStatus: &universal.MessageStatus{
			OperationStatus:    universal.OperationStatus_E_OPERATIONSTATUS_ERROR,
			SignedMessageFault: universal.MessageFault_E_MESSAGEFAULT_ERROR_BAD_PARAMETER,
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	var diag vcpDiagnostics
	diag.response(rawReply)
	if diag.OperationStatus != "OPERATIONSTATUS_ERROR" || diag.MessageFault != "MESSAGEFAULT_ERROR_BAD_PARAMETER" || diag.ResponseFault != int32(universal.MessageFault_E_MESSAGEFAULT_ERROR_BAD_PARAMETER) {
		t.Fatalf("unexpected diagnostics: %+v", diag)
	}

	// Verify trip_plan_options parsing
	tripReq, isExt, err := parseExtendedWaypointRequest([]byte(`{"waypoints":"`+sampleOrder+`","trip_plan_options":{"destination_start_soe":85,"destination_arrival_soe":40}}`), true)
	if err != nil || !isExt || tripReq.TripPlanOptions == nil || tripReq.TripPlanOptions.DestinationStartSoe != 85 || tripReq.TripPlanOptions.DestinationArrivalSoe != 40 {
		t.Fatalf("unexpected trip plan parse: %+v, ext=%v, err=%v", tripReq, isExt, err)
	}
	if _, _, err := parseExtendedWaypointRequest([]byte(`{"waypoints":"`+sampleOrder+`","trip_plan_options":{"destination_start_soe":120,"destination_arrival_soe":40}}`), true); err == nil {
		t.Fatal("expected out-of-range SOE to fail")
	}

	// Verify GPS extension parsing & protobuf encoding for fields 106 and 53
	for _, fieldNum := range []int32{106, 53} {
		body := fmt.Sprintf(`{"waypoints":"37.554599,126.971647","format":"VCP_GPS_EXT","gps_extension":{"field_number":%d,"lat":37.554599,"lon":126.971647,"order":0}}`, fieldNum)
		gpsReq, extFlag, parseErr := parseExtendedWaypointRequest([]byte(body), true)
		if parseErr != nil || !extFlag || gpsReq.GPSExtension == nil || gpsReq.GPSExtension.FieldNumber != fieldNum {
			t.Fatalf("unexpected gps extension parse for field %d: %+v, err=%v", fieldNum, gpsReq, parseErr)
		}
		wireBytes, encErr := buildGPSExtensionAction(*gpsReq.GPSExtension)
		if encErr != nil || len(wireBytes) == 0 {
			t.Fatalf("failed to encode field %d: %v", fieldNum, encErr)
		}
		var action carserver.Action
		if err := proto.Unmarshal(wireBytes, &action); err != nil {
			t.Fatalf("encoded action for field %d is not valid protobuf: %v", fieldNum, err)
		}
		if action.GetVehicleAction() == nil {
			t.Fatalf("missing VehicleAction wrapper for field %d", fieldNum)
		}
	}
	if _, _, err := parseExtendedWaypointRequest([]byte(`{"waypoints":"37.55,126.97","format":"VCP_GPS_EXT","gps_extension":{"field_number":99,"lat":37.55,"lon":126.97}}`), true); err == nil {
		t.Fatal("expected unsupported field number 99 to fail")
	}

	// Verify service routes extended requests to sendExtended without breaking standard send
	s := testSigner()
	extCalled := 0
	s.send = func(_ context.Context, _, _, _ string) result {
		t.Fatal("standard send should not be called for extended request")
		return result{}
	}
	s.sendExtended = func(_ context.Context, vin, bearer string, req vcpCommandRequest) result {
		extCalled++
		if vin != sampleVIN || bearer != "Bearer mock-oauth" || req.TripPlanOptions == nil || req.TripPlanOptions.DestinationStartSoe != 85 {
			t.Fatalf("unexpected extended args: %+v", req)
		}
		return result{SignedCommandAttempted: true, Response: &commandResponse{Result: true}, VCPDiagnostics: &vcpDiagnostics{OperationStatus: "OPERATIONSTATUS_OK", MessageFault: "MESSAGEFAULT_ERROR_NONE"}}
	}
	extBody := `{"waypoints":"` + sampleOrder + `","trip_plan_options":{"destination_start_soe":85,"destination_arrival_soe":40}}`
	w := serve(s, testRequest(s, "POST", samplePath, extBody, strings.Repeat("e", 43), s.instance))
	if w.Code != 200 || extCalled != 1 || !strings.Contains(w.Body.String(), "OPERATIONSTATUS_OK") {
		t.Fatalf("unexpected extended response: code=%d body=%s", w.Code, w.Body.String())
	}
}
