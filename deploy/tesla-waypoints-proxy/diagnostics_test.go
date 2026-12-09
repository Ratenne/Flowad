package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"

	"github.com/teslamotors/vehicle-command/pkg/connector"
	"github.com/teslamotors/vehicle-command/pkg/connector/inet"
	"github.com/teslamotors/vehicle-command/pkg/protocol"
	carserver "github.com/teslamotors/vehicle-command/pkg/protocol/protobuf/carserver"
	"github.com/teslamotors/vehicle-command/pkg/protocol/protobuf/signatures"
	universal "github.com/teslamotors/vehicle-command/pkg/protocol/protobuf/universalmessage"
	"github.com/teslamotors/vehicle-command/pkg/proxy"
	"github.com/teslamotors/vehicle-command/pkg/vcpobserve"
	"github.com/teslamotors/vehicle-command/pkg/vehicle"
	"google.golang.org/protobuf/encoding/protowire"
	"google.golang.org/protobuf/proto"
)

func TestCarServerDiagnostics(t *testing.T) {
	for _, tc := range []struct {
		name              string
		wire              []byte
		decision          string
		present, explicit *bool
		code              *int32
	}{
		{"explicit OK", []byte{0x0a, 2, 8, 0}, "EXPLICIT_ACTION_OK", ptr(true), ptr(true), ptr(int32(0))},
		{"explicit error", []byte{0x0a, 2, 8, 1}, "EXPLICIT_ACTION_ERROR", ptr(true), ptr(true), ptr(int32(1))},
		{"no status", []byte{0x12, 0}, "SDK_SUCCESS_WITHOUT_ACTION_STATUS", ptr(false), nil, nil},
		{"default OK", []byte{0x0a, 0}, "ACTION_STATUS_DEFAULT_OK", ptr(true), ptr(false), ptr(int32(0))},
		{"unknown enum", []byte{0x0a, 2, 8, 17}, "UNKNOWN_ACTION_STATUS", ptr(true), ptr(true), ptr(int32(17))},
		{"no payload", nil, "EMPTY_RESPONSE_PAYLOAD", ptr(false), nil, nil},
		{"invalid protobuf", []byte{0x0a, 8, 0}, "RESPONSE_DECODE_FAILED", nil, nil, nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			trace := newTrace(customImplementation, universal.Domain_DOMAIN_INFOTAINMENT)
			var parsed carserver.Response
			err := proto.Unmarshal(tc.wire, &parsed)
			trace.CarServerResponse(tc.wire, &parsed, err)
			d := trace.data
			if d.SuccessDecision != tc.decision || !equalPtr(d.ActionStatusPresent, tc.present) ||
				!equalPtr(d.OperationStatusFieldPresent, tc.explicit) || !equalPtr(d.OperationStatusCode, tc.code) {
				t.Fatalf("incorrect diagnostic: %+v", d)
			}
		})
	}
}

func equalPtr[T comparable](p, q *T) bool {
	if p == nil || q == nil {
		return p == q
	}
	return *p == *q
}

func TestUnknownFieldsAndReasonAreSafe(t *testing.T) {
	const canary = "private-canary-unused-fixture"
	first := protowire.AppendTag(nil, 102, protowire.BytesType)
	first = protowire.AppendString(first, canary)
	second := protowire.AppendTag(nil, 103, protowire.VarintType)
	second = protowire.AppendVarint(second, 9)
	msg := &carserver.Response{ActionStatus: &carserver.ActionStatus{
		Result:       carserver.OperationStatus_E_OPERATIONSTATUS_ERROR,
		ResultReason: &carserver.ResultReason{Reason: &carserver.ResultReason_PlainText{PlainText: canary}},
	}}
	msg.ProtoReflect().SetUnknown(append(append([]byte{}, first...), first...))
	msg.ActionStatus.ProtoReflect().SetUnknown(second)
	payload, err := proto.Marshal(msg)
	if err != nil {
		t.Fatal(err)
	}
	trace := newTrace(customImplementation, universal.Domain_DOMAIN_INFOTAINMENT)
	trace.CarServerResponse(payload, msg, nil)
	d := trace.data
	if *d.UnknownFieldCount != 3 || *d.UnknownFieldBytes != 2*len(first)+len(second) ||
		len(d.UnknownFieldNumbers) != 2 || d.UnknownFieldNumbers[0] != 102 || d.UnknownFieldNumbers[1] != 103 || d.ResultReason != "REDACTED" {
		t.Fatalf("incorrect unknown field diagnostic: %+v", d)
	}
	data, _ := json.Marshal(d)
	if bytes.Contains(data, []byte(canary)) {
		t.Fatal("sensitive free-form content returned")
	}
}

func TestActionEnvelopeAndSessionOutcomes(t *testing.T) {
	reply := &universal.RoutableMessage{SignedMessageStatus: &universal.MessageStatus{
		SignedMessageFault: universal.MessageFault_E_MESSAGEFAULT_ERROR_UNKNOWN_KEY_ID,
	}}
	trace := newTrace(customImplementation, universal.Domain_DOMAIN_INFOTAINMENT)
	trace.SessionResult(protocol.ErrKeyNotPaired)
	failure := trace.result(context.Background())
	if failure.Error != "VIRTUAL_KEY_REQUIRED" || *failure.VCPDiagnostics.SessionEstablished ||
		failure.VCPDiagnostics.SDKReturnedError != nil || failure.VCPDiagnostics.ResponseAuthenticated != nil {
		t.Fatalf("session conflated with action: %+v", failure)
	}
	trace.SessionResult(nil)
	trace.ActionResponse(reply, 50, true, errors.New("secret error"))
	if trace.data.SuccessDecision != "RESPONSE_AUTH_FAILED" || *trace.data.ResponseAuthenticated || trace.data.ActionStatusPresent != nil {
		t.Fatal("incorrect authentication failure")
	}
	trace.ActionResponse(reply, 21, false, nil)
	trace.SDKResult(protocol.ErrKeyNotPaired)
	if d := trace.result(context.Background()).VCPDiagnostics; d.SuccessDecision != "ROUTABLE_MESSAGE_ERROR" ||
		*d.ResponseAuthenticated || !*d.ResponseCorrelationMatched || *d.ResponsePayloadBytes != 21 {
		t.Fatalf("incorrect routable status: %+v", d)
	}
	trace = newTrace(customImplementation, universal.Domain_DOMAIN_INFOTAINMENT)
	trace.ActionResponse(&universal.RoutableMessage{}, 3, true, nil)
	if !*trace.data.ResponseAuthenticated {
		t.Fatal("authenticated encryption not recorded")
	}
	trace.ActionResponse(reply, 4, true, protocol.ErrReplayedResponse)
	if !*trace.data.ResponseAuthenticated || *trace.data.ResponsePayloadBytes != 3 {
		t.Fatal("a replay changed the delivered action diagnostic")
	}
	trace = newTrace(customImplementation, universal.Domain_DOMAIN_INFOTAINMENT)
	trace.ActionResponse(reply, 4, true, protocol.ErrReplayedResponse)
	if trace.data.SuccessDecision != "RESPONSE_REPLAY_REJECTED" {
		t.Fatal("replay reason missing")
	}
	for _, tc := range []struct {
		err  error
		code string
	}{
		{context.DeadlineExceeded, "COMMAND_TIMEOUT"},
		{protocol.NewError("test fixture", true, false), "COMMAND_RESULT_UNKNOWN"},
	} {
		trace.SDKResult(tc.err)
		if got := trace.result(context.Background()); got.Error != tc.code {
			t.Fatalf("got %s, want %s", got.Error, tc.code)
		}
	}
}

func TestWaypointsPreSignSerialization(t *testing.T) {
	key := protocol.UnmarshalECDHPrivateKey(bytes.Repeat([]byte{7}, 32))
	conn := &fleetConnector{vin: sampleVIN, inbox: make(chan []byte, connector.BufferSize)}
	car, err := vehicle.NewVehicle(conn, key, nil)
	if err != nil {
		t.Fatal(err)
	}
	trace := newTrace(customImplementation, universal.Domain_DOMAIN_INFOTAINMENT)
	var captured [][]byte
	trace.actionPayload = func(payload []byte) { captured = append(captured, bytes.Clone(payload)) }
	ctx := vcpobserve.WithObserver(context.Background(), trace)
	_ = car.NavigateToWaypoints(ctx, sampleOrder)
	var params proxy.RequestParameters
	if err = json.Unmarshal([]byte(`{"waypoints":"`+sampleOrder+`"}`), &params); err != nil {
		t.Fatal(err)
	}
	action, err := proxy.ExtractCommandAction(ctx, command, params)
	if err != nil {
		t.Fatal(err)
	}
	_ = action(car)
	if len(captured) != 2 || !bytes.Equal(captured[0], captured[1]) {
		t.Fatal("pre-sign payload mismatch")
	}
	fixtureBytes, err := os.ReadFile("payload_fixture.json")
	if err != nil {
		t.Fatal(err)
	}
	var expected struct {
		Sha256    string
		Bytes     int
		Waypoints string
	}
	if err = json.Unmarshal(fixtureBytes, &expected); err != nil {
		t.Fatal(err)
	}
	hash := sha256.Sum256(captured[0])
	if expected.Waypoints != sampleOrder || expected.Bytes != len(captured[0]) || expected.Sha256 != hex.EncodeToString(hash[:]) {
		t.Fatal("Go and Python fixture payloads differ")
	}
	msg := &universal.RoutableMessage{
		ToDestination: &universal.Destination{SubDestination: &universal.Destination_Domain{Domain: universal.Domain_DOMAIN_INFOTAINMENT}},
		Flags:         vehicle.DefaultFlags,
		Payload:       &universal.RoutableMessage_ProtobufMessageAsBytes{ProtobufMessageAsBytes: captured[0]},
		SubSigData: &universal.RoutableMessage_SignatureData{SignatureData: &signatures.SignatureData{
			SigType: &signatures.SignatureData_HMAC_PersonalizedData{HMAC_PersonalizedData: &signatures.HMAC_Personalized_Signature_Data{}},
		}},
	}
	packet, err := proto.Marshal(msg)
	if err != nil {
		t.Fatal(err)
	}
	trace.ActionRequest(packet)
	if d := trace.data; d.RequestFlags == nil || *d.RequestFlags != 2 || !*d.EncryptResponseRequested ||
		d.CommandPayloadSha256 != expected.Sha256 || *d.CommandFieldNumber != 90 || *d.TripPlanOptionsPresent || d.RequestAuthMethod != "HMAC" {
		t.Fatalf("unexpected Go signing envelope diagnostics: %+v", d)
	}

	var decoded carserver.Action
	if err = proto.Unmarshal(captured[0], &decoded); err != nil {
		t.Fatal(err)
	}
	inner := decoded.GetVehicleAction()
	request := inner.GetNavigationWaypointsRequest()
	if request.GetWaypoints() != sampleOrder || request.GetTripPlanOptions() != nil ||
		inner.ProtoReflect().Descriptor().Fields().ByName("navigationWaypointsRequest").Number() != 90 {
		t.Fatal("field number, optional settings, or waypoint order changed")
	}
}

func TestReferenceTransportCountsSessionsAndLimitsAction(t *testing.T) {
	original := http.DefaultTransport
	t.Cleanup(func() { http.DefaultTransport = original })
	var calls []string
	http.DefaultTransport = roundTrip(func(r *http.Request) (*http.Response, error) {
		calls = append(calls, r.URL.Path)
		return &http.Response{StatusCode: 307, Header: http.Header{"Location": {"https://other.invalid/retry"}}, Body: io.NopCloser(strings.NewReader("fixture"))}, nil
	})
	trace := newTrace(referenceImplementation, universal.Domain_DOMAIN_VEHICLE_SECURITY, universal.Domain_DOMAIN_INFOTAINMENT)
	ctx := vcpobserve.WithObserver(context.Background(), trace)
	car := inet.NewConnection(sampleVIN, "Bearer fixture", "fleet-api.prd.na.vn.cloud.tesla.com", "fixture")
	defer car.Close()
	session := vcpobserve.ForRequest(ctx, false, universal.Domain_DOMAIN_VEHICLE_SECURITY)
	action := vcpobserve.ForRequest(ctx, true, universal.Domain_DOMAIN_INFOTAINMENT)
	_ = car.Send(session, []byte{1})
	_ = car.Send(action, []byte{1})
	if err := car.Send(action, []byte{1}); err == nil || !protocol.MayHaveSucceeded(err) ||
		trace.data.SessionRequestCount != 1 || trace.data.SignedActionRequestCount != 1 || len(calls) != 2 || *trace.data.TeslaHTTPStatus != 307 {
		t.Fatal("wrong session/action counts, retry, or redirect")
	}
}

func TestReferenceAllowlistAndDispatch(t *testing.T) {
	s := testSigner()
	const referencePath = "/reference" + samplePath
	body := `{ "waypoints": "` + sampleOrder + `" }`
	if w := serve(s, testRequest(s, "POST", referencePath, body, strings.Repeat("x", 43), s.instance)); w.Code != 404 {
		t.Fatalf("disabled reference returned %d", w.Code)
	}
	calls := 0
	s.reference = func(_ context.Context, _ string, _ string, wire []byte) result {
		calls++
		if !bytes.Equal(wire, []byte(body)) {
			t.Fatal("reference payload bytes changed")
		}
		return result{Response: &commandResponse{Result: true}}
	}
	for _, path := range []string{"/reference/api/1/vehicles", "/reference" + strings.Replace(samplePath, command, "door_unlock", 1)} {
		if w := serve(s, testRequest(s, "POST", path, body, strings.Repeat("x", 43), s.instance)); w.Code != 404 {
			t.Fatal(w.Code)
		}
	}
	if w := serve(s, httptest.NewRequest("POST", referencePath, strings.NewReader(body))); w.Code != 403 {
		t.Fatal(w.Code)
	}
	nonce := strings.Repeat("y", 43)
	for _, status := range []int{200, 403} {
		if w := serve(s, testRequest(s, "POST", referencePath, body, nonce, s.instance)); w.Code != status {
			t.Fatal(w.Code)
		}
	}
	if calls != 1 {
		t.Fatal("duplicate reference action")
	}
	if w := serve(s, testRequest(s, "GET", "/reference/capabilities", "", strings.Repeat("z", 43), "")); w.Code != 200 ||
		!strings.Contains(w.Body.String(), referenceBuild) || !strings.Contains(w.Body.String(), sdkCommit) {
		t.Fatal(w.Code)
	}
}

func TestReferenceRejectsUnmatchedRegionAndRedactsToken(t *testing.T) {
	key := protocol.UnmarshalECDHPrivateKey(bytes.Repeat([]byte{7}, 32))
	send, err := newReferenceSender(key)
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ token, want string }{
		{"Bearer canary-credential", "REAUTH_REQUIRED"},
		{"Bearer x." + base64.RawStdEncoding.EncodeToString([]byte(`{"aud":["https://fleet-api.prd.eu.vn.cloud.tesla.com"]}`)) + ".x", "INCORRECT_REGION"},
	} {
		result := send(context.Background(), sampleVIN, tc.token, []byte(`{"waypoints":"`+sampleOrder+`"}`))
		wire, _ := json.Marshal(result)
		if result.Error != tc.want || result.SignedCommandAttempted || bytes.Contains(wire, []byte(tc.token)) {
			t.Fatal("incorrect reference preflight")
		}
	}
}
