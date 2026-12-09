package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"net/url"
	"slices"
	"sync"

	"github.com/teslamotors/vehicle-command/pkg/protocol"
	carserver "github.com/teslamotors/vehicle-command/pkg/protocol/protobuf/carserver"
	universal "github.com/teslamotors/vehicle-command/pkg/protocol/protobuf/universalmessage"
	"google.golang.org/protobuf/encoding/protowire"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/reflect/protoreflect"
)

const (
	customImplementation    = "FLOWAD_CUSTOM"
	referenceImplementation = "TESLA_HTTP_REFERENCE"
)

var errRegionMismatch = protocol.NewError("unexpected Fleet API origin", false, false)

type vcpDiagnostics struct {
	ProxyImplementation            string   `json:"proxyImplementation"`
	SDKCommit                      *string  `json:"sdkCommit"`
	SDKName                        string   `json:"sdkName,omitempty"`
	SDKVersion                     string   `json:"sdkVersion,omitempty"`
	ProtocolVersion                string   `json:"protocolVersion,omitempty"`
	ProtobufVersion                string   `json:"protobufVersion,omitempty"`
	WaypointsFormat                string   `json:"waypointsFormat,omitempty"`
	CommandFieldNumber             *int     `json:"commandFieldNumber,omitempty"`
	CommandDomain                  string   `json:"commandDomain,omitempty"`
	RequestAuthMethod              string   `json:"requestAuthMethod,omitempty"`
	RequestFlags                   *uint32  `json:"requestFlags,omitempty"`
	EncryptResponseRequested       *bool    `json:"encryptResponseRequested,omitempty"`
	TripPlanOptionsPresent         *bool    `json:"tripPlanOptionsPresent,omitempty"`
	CommandPayloadBytes            *int     `json:"commandPayloadBytes,omitempty"`
	CommandPayloadSha256           string   `json:"commandPayloadSha256,omitempty"`
	FailureStage                   string   `json:"failureStage,omitempty"`
	SessionEstablished             *bool    `json:"sessionEstablished"`
	SessionDomains                 []string `json:"sessionDomains"`
	AuthMethod                     string   `json:"authMethod"`
	SessionRequestCount            int      `json:"sessionRequestCount"`
	SessionRequestDomains          []string `json:"sessionRequestDomains"`
	SignedActionRequestCount       int      `json:"signedActionRequestCount"`
	TeslaHTTPStatus                *int     `json:"teslaHttpStatus"`
	RoutableMessageBytes           *int     `json:"routableMessageBytes"`
	ResponseReceived               *bool    `json:"responseReceived"`
	ResponseDomain                 string   `json:"responseDomain,omitempty"`
	ResponseCorrelationMatched     *bool    `json:"responseCorrelationMatched"`
	ResponsePayloadBytes           *int     `json:"responsePayloadBytes"`
	DecodedPayloadBytes            *int     `json:"decodedPayloadBytes"`
	ResponseAuthenticated          *bool    `json:"responseAuthenticated"`
	ResponseEncrypted              *bool    `json:"responseEncrypted"`
	ResponseDecoded                *bool    `json:"responseDecoded"`
	RoutableMessageStatusPresent   *bool    `json:"routableMessageStatusPresent"`
	RoutableMessageFault           string   `json:"routableMessageFault,omitempty"`
	RoutableMessageFaultCode       *int32   `json:"routableMessageFaultCode"`
	RoutableMessageOperationStatus string   `json:"routableMessageOperationStatus,omitempty"`
	ActionStatusPresent            *bool    `json:"actionStatusPresent"`
	OperationStatusFieldPresent    *bool    `json:"operationStatusFieldPresent"`
	OperationStatus                string   `json:"operationStatus,omitempty"`
	OperationStatusCode            *int32   `json:"operationStatusCode"`
	ResultReason                   string   `json:"resultReason,omitempty"`
	UnknownFieldCount              *int     `json:"unknownFieldCount"`
	UnknownFieldNumbers            []int    `json:"unknownFieldNumbers"`
	UnknownFieldBytes              *int     `json:"unknownFieldBytes"`
	SDKReturnedError               *bool    `json:"sdkReturnedError"`
	SDKErrorType                   string   `json:"sdkErrorType,omitempty"`
	SDKErrorCode                   string   `json:"sdkErrorCode,omitempty"`
	SuccessDecision                string   `json:"successDecision"`
	VehicleExecutionConfirmed      bool     `json:"vehicleExecutionConfirmed"`
}

type trace struct {
	mu                     sync.Mutex
	data                   vcpDiagnostics
	sessionErr, sdkErr     error
	sessionStatus          int
	actionDeliveryObserved bool
	actionPayload          func([]byte) // Used only by fixture tests before signing.
}

func ptr[T any](v T) *T { return &v }

func newTrace(implementation string, domains ...universal.Domain) *trace {
	d := vcpDiagnostics{
		ProxyImplementation: implementation, SDKCommit: ptr(sdkCommit), SDKName: "vehicle-command", AuthMethod: "HMAC",
		SuccessDecision:       "RESPONSE_DIAGNOSTICS_UNAVAILABLE",
		SessionRequestDomains: []string{}, UnknownFieldNumbers: []int{},
	}
	for _, domain := range domains {
		d.SessionDomains = append(d.SessionDomains, domain.String())
	}
	return &trace{data: d}
}

func (t *trace) BeforeFleetRequest(target *url.URL, action bool, domain universal.Domain) error {
	t.mu.Lock()
	defer t.mu.Unlock()
	if target.Scheme+"://"+target.Host != fleetOrigin {
		return errRegionMismatch
	}
	if action {
		if t.data.SignedActionRequestCount != 0 {
			return protocol.NewError("signed action already attempted", true, false)
		}
		t.data.SignedActionRequestCount++
	} else {
		t.data.SessionRequestCount++
		name := domain.String()
		if !slices.Contains(t.data.SessionRequestDomains, name) {
			t.data.SessionRequestDomains = append(t.data.SessionRequestDomains, name)
		}
	}
	return nil
}

func (t *trace) FleetStatus(action bool, status int) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if action {
		t.data.TeslaHTTPStatus = ptr(status)
	} else if t.sessionStatus == 0 || status != 200 {
		t.sessionStatus = status
	}
}

func (t *trace) FleetEnvelope(size int, err error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if err != nil {
		t.data.SuccessDecision = "FLEET_RESPONSE_DECODE_FAILED"
		return
	}
	t.data.RoutableMessageBytes = ptr(size)
	t.data.ResponseReceived = ptr(size != 0)
	if size == 0 {
		t.data.SuccessDecision = "EMPTY_ROUTABLE_RESPONSE"
	}
}

func (t *trace) SessionResult(err error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.data.SessionEstablished = ptr(err == nil)
	t.sessionErr = err
}

func (t *trace) ActionPayload(payload []byte) {
	if t.actionPayload != nil {
		t.actionPayload(payload)
	}
}

// ActionRequest reads the exact serialized envelope before Fleet transport.
func (t *trace) ActionRequest(packet []byte) {
	var envelope universal.RoutableMessage
	if proto.Unmarshal(packet, &envelope) != nil {
		return
	}
	payload := envelope.GetProtobufMessageAsBytes()
	var action carserver.Action
	if proto.Unmarshal(payload, &action) != nil {
		return
	}
	req := action.GetVehicleAction().GetNavigationWaypointsRequest()
	if req == nil {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	t.data.CommandFieldNumber = ptr(int(action.GetVehicleAction().ProtoReflect().Descriptor().Fields().ByName("navigationWaypointsRequest").Number()))
	t.data.CommandDomain = envelope.GetToDestination().GetDomain().String()
	if envelope.GetSignatureData().GetHMAC_PersonalizedData() != nil {
		t.data.RequestAuthMethod = "HMAC"
	}
	t.data.RequestFlags = ptr(envelope.GetFlags())
	t.data.EncryptResponseRequested = ptr(envelope.GetFlags()&(1<<universal.Flags_FLAG_ENCRYPT_RESPONSE) != 0)
	t.data.TripPlanOptionsPresent = ptr(req.GetTripPlanOptions() != nil)
	t.data.CommandPayloadBytes = ptr(len(payload))
	sum := sha256.Sum256(payload)
	t.data.CommandPayloadSha256 = hex.EncodeToString(sum[:])
}

func (t *trace) ActionResponse(message *universal.RoutableMessage, payloadBytes int, encrypted bool, authErr error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	// Only the first deliverable reply can be consumed for this Action. A
	// later duplicate cannot replace the reply's authentication evidence.
	if t.actionDeliveryObserved {
		return
	}
	t.actionDeliveryObserved = authErr == nil
	d := &t.data
	d.ResponseReceived = ptr(true)
	d.ResponseCorrelationMatched = ptr(true)
	d.ResponseDomain = message.GetFromDestination().GetDomain().String()
	d.ResponseEncrypted = ptr(encrypted)
	d.ResponsePayloadBytes = ptr(payloadBytes)
	if status := message.GetSignedMessageStatus(); status != nil {
		d.RoutableMessageStatusPresent = ptr(true)
		d.RoutableMessageFault = status.GetSignedMessageFault().String()
		d.RoutableMessageFaultCode = ptr(int32(status.GetSignedMessageFault()))
		d.RoutableMessageOperationStatus = status.GetOperationStatus().String()
	} else {
		d.RoutableMessageStatusPresent = ptr(false)
	}
	if authErr != nil {
		if errors.Is(authErr, protocol.ErrReplayedResponse) {
			d.SuccessDecision = "RESPONSE_REPLAY_REJECTED"
		} else {
			d.SuccessDecision = "RESPONSE_AUTH_FAILED"
		}
		d.ResponseAuthenticated = ptr(false)
		return
	}
	d.ResponseAuthenticated = ptr(encrypted)
	if protocol.GetError(message) != nil {
		d.SuccessDecision = "ROUTABLE_MESSAGE_ERROR"
	}
}

func (t *trace) CarServerResponse(payload []byte, response *carserver.Response, err error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	d := &t.data
	d.DecodedPayloadBytes = ptr(len(payload))
	d.ResponseDecoded = ptr(err == nil)
	if err != nil {
		d.SuccessDecision = "RESPONSE_DECODE_FAILED"
		return
	}
	if len(payload) == 0 {
		d.SuccessDecision = "EMPTY_RESPONSE_PAYLOAD"
	}
	var count, size int
	var numbers []int
	recordUnknown(response.ProtoReflect(), &count, &size, &numbers)
	slices.Sort(numbers)
	d.UnknownFieldCount, d.UnknownFieldBytes = ptr(count), ptr(size)
	numbers = slices.Compact(numbers)
	d.UnknownFieldNumbers = append([]int{}, numbers[:min(128, len(numbers))]...)

	status := response.GetActionStatus()
	d.ActionStatusPresent = ptr(status != nil)
	if status == nil {
		if len(payload) != 0 {
			d.SuccessDecision = "SDK_SUCCESS_WITHOUT_ACTION_STATUS"
		}
		return
	}
	d.OperationStatusFieldPresent = ptr(hasWireStatus(payload))
	d.OperationStatusCode = ptr(int32(status.GetResult()))
	d.OperationStatus = status.GetResult().String()
	if status.GetResultReason() != nil {
		// The free-form reason can contain identifiers or payload fragments.
		d.ResultReason = "REDACTED"
	}
	switch status.GetResult() {
	case carserver.OperationStatus_E_OPERATIONSTATUS_OK:
		d.SuccessDecision = "EXPLICIT_ACTION_OK"
		if !*d.OperationStatusFieldPresent {
			d.SuccessDecision = "ACTION_STATUS_DEFAULT_OK"
		}
	case carserver.OperationStatus_E_OPERATIONSTATUS_ERROR:
		d.SuccessDecision = "EXPLICIT_ACTION_ERROR"
	default:
		d.SuccessDecision = "UNKNOWN_ACTION_STATUS"
	}
}

func hasWireStatus(payload []byte) bool {
	for len(payload) != 0 {
		number, kind, n := protowire.ConsumeField(payload)
		if n < 0 {
			return false
		}
		if number == 1 && kind == protowire.BytesType {
			_, _, tag := protowire.ConsumeTag(payload)
			status, _ := protowire.ConsumeBytes(payload[tag:n])
			for len(status) != 0 {
				field, wireType, consumed := protowire.ConsumeField(status)
				if consumed < 0 {
					break
				}
				if field == 1 && wireType == protowire.VarintType {
					return true
				}
				status = status[consumed:]
			}
		}
		payload = payload[n:]
	}
	return false
}

func recordUnknown(message protoreflect.Message, count, size *int, fields *[]int) {
	for unknown := message.GetUnknown(); len(unknown) != 0; {
		number, _, n := protowire.ConsumeField(unknown)
		if n < 0 {
			break
		}
		*count += 1
		*size += n
		*fields = append(*fields, int(number))
		unknown = unknown[n:]
	}
	message.Range(func(field protoreflect.FieldDescriptor, value protoreflect.Value) bool {
		switch {
		case field.IsMap():
			if field.MapValue().Message() != nil {
				value.Map().Range(func(_ protoreflect.MapKey, element protoreflect.Value) bool {
					recordUnknown(element.Message(), count, size, fields)
					return true
				})
			}
		case field.Message() != nil && field.IsList():
			list := value.List()
			for i := 0; i < list.Len(); i++ {
				recordUnknown(list.Get(i).Message(), count, size, fields)
			}
		case field.Message() != nil:
			recordUnknown(value.Message(), count, size, fields)
		}
		return true
	})
}

func (t *trace) SDKResult(err error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.sdkErr = err
	t.data.SDKReturnedError = ptr(err != nil)
}

func (t *trace) result(ctx context.Context) result {
	t.mu.Lock()
	defer t.mu.Unlock()
	d := t.data
	d.SessionRequestDomains = slices.Clone(d.SessionRequestDomains)
	attempted := d.SignedActionRequestCount != 0
	status := t.sessionStatus
	stage, err := "VCP_SESSION", t.sessionErr
	if d.SDKReturnedError != nil {
		stage, err, status = "TESLA_COMMAND", t.sdkErr, 0
		if d.TeslaHTTPStatus != nil {
			status = *d.TeslaHTTPStatus
		}
		if err == nil {
			return result{SignedCommandAttempted: attempted, TeslaHTTPStatus: status, Response: &commandResponse{Result: true}, VCPDiagnostics: &d}
		}
	}
	if err == nil {
		stage, err = "PROXY", protocol.NewError("reference proxy did not run a signed action", false, false)
	}
	if ctx.Err() == context.DeadlineExceeded && (attempted || t.sessionErr == nil) {
		err = ctx.Err()
	}
	r := normalized(err, attempted, status, stage)
	d.FailureStage, d.SDKErrorCode = stage, r.Error
	switch {
	case errors.Is(err, context.DeadlineExceeded):
		d.SDKErrorType = "DEADLINE_EXCEEDED"
	case errors.Is(err, protocol.ErrKeyNotPaired):
		d.SDKErrorType = "KEY_NOT_PAIRED"
	case protocol.IsNominalError(err):
		d.SDKErrorType = "NOMINAL"
	default:
		var routable *protocol.RoutableMessageError
		var command *protocol.CommandError
		if errors.As(err, &routable) {
			d.SDKErrorType = "ROUTABLE_MESSAGE"
		} else if errors.As(err, &command) {
			d.SDKErrorType = "COMMAND"
		}
	}
	r.VCPDiagnostics = &d
	return r
}
