package main

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/teslamotors/vehicle-command/pkg/connector"
	"github.com/teslamotors/vehicle-command/pkg/connector/inet"
	"github.com/teslamotors/vehicle-command/pkg/protocol"
	carserver "github.com/teslamotors/vehicle-command/pkg/protocol/protobuf/carserver"
	universal "github.com/teslamotors/vehicle-command/pkg/protocol/protobuf/universalmessage"
	"github.com/teslamotors/vehicle-command/pkg/vehicle"
	"google.golang.org/protobuf/encoding/protowire"
	"google.golang.org/protobuf/proto"
)

// The SDK performs the handshake, command encoding and VCP signing. This
// connector fixes the Fleet API origin and does not permit a second action.
type vcpDiagnostics struct {
	SessionRequests int    `json:"sessionRequests"`
	SignedActions   int    `json:"signedActions"`
	AuthMethod      string `json:"authMethod,omitempty"`
	RequestFlags    uint32 `json:"requestFlags,omitempty"`
	CommandBytes    int    `json:"commandBytes,omitempty"`
	ResponseBytes   int    `json:"responseBytes"`
	ResponseFault   int32  `json:"responseFault"`
	OperationStatus string `json:"operationStatus,omitempty"`
	MessageFault    string `json:"messageFault,omitempty"`
	ActionStatus    string `json:"actionStatus,omitempty"`
	ActionReason    string `json:"actionReason,omitempty"`
}

type tripPlanOptions struct {
	DestinationStartSoe   int32 `json:"destination_start_soe"`
	DestinationArrivalSoe int32 `json:"destination_arrival_soe"`
}

type gpsExtension struct {
	FieldNumber int32   `json:"field_number"`
	Lat         float64 `json:"lat"`
	Lon         float64 `json:"lon"`
	Order       int32   `json:"order,omitempty"`
}

type vcpCommandRequest struct {
	Waypoints       string
	TripPlanOptions *tripPlanOptions
	GPSExtension    *gpsExtension
}

type extendedSender func(context.Context, string, string, vcpCommandRequest) result

func (d *vcpDiagnostics) request(m *universal.RoutableMessage) {
	if m.GetSessionInfoRequest() != nil {
		d.SessionRequests++
		return
	}
	d.SignedActions++
	if m.GetSignatureData().GetHMAC_PersonalizedData() != nil {
		d.AuthMethod = "HMAC"
	}
	d.RequestFlags = m.GetFlags()
	d.CommandBytes = len(m.GetProtobufMessageAsBytes())
}
func (d *vcpDiagnostics) response(payload []byte) {
	var m universal.RoutableMessage
	if proto.Unmarshal(payload, &m) == nil {
		d.ResponseBytes = len(payload)
		status := m.GetSignedMessageStatus()
		d.ResponseFault = int32(status.GetSignedMessageFault())
		d.OperationStatus = status.GetOperationStatus().String()
		d.MessageFault = status.GetSignedMessageFault().String()
	}
}

type fleetConnector struct {
	client      *http.Client
	origin      string
	vin, bearer string
	inbox       chan []byte
	closeOnce   sync.Once
	attempted   atomic.Bool
	status      atomic.Int32
	diagnostics *vcpDiagnostics
}

func (c *fleetConnector) VIN() string                               { return c.vin }
func (c *fleetConnector) Receive() <-chan []byte                    { return c.inbox }
func (c *fleetConnector) Close()                                    { c.closeOnce.Do(func() { close(c.inbox) }) }
func (c *fleetConnector) PreferredAuthMethod() connector.AuthMethod { return connector.AuthMethodHMAC }
func (c *fleetConnector) RetryInterval() time.Duration              { return time.Second }
func (c *fleetConnector) AllowedLatency() time.Duration             { return 10 * time.Second }
func (c *fleetConnector) Send(ctx context.Context, payload []byte) error {
	var message universal.RoutableMessage
	if proto.Unmarshal(payload, &message) != nil {
		return protocol.NewError("invalid SDK message", false, false)
	}
	handshake := message.GetSessionInfoRequest() != nil
	if !handshake {
		if message.GetSignatureData() == nil || len(message.GetProtobufMessageAsBytes()) == 0 {
			return protocol.NewError("unsigned action", false, false)
		}
		if !c.attempted.CompareAndSwap(false, true) {
			return protocol.NewError("signed action already attempted", true, false)
		}
	}
	if c.diagnostics != nil {
		c.diagnostics.request(&message)
	}
	c.status.Store(0)
	command := struct {
		Payload []byte `json:"routable_message"`
	}{payload}
	client := *c.client
	client.Transport = statusTransport{base: client.Transport, record: &c.status}
	body, err := inet.SendFleetAPICommand(ctx, &client, "Flowad-WAYPOINTS/1", c.bearer, c.origin+"/api/1/vehicles/"+c.vin+"/signed_command", command)
	if err != nil {
		var upstream *inet.HTTPError
		if errors.As(err, &upstream) {
			c.status.Store(int32(upstream.Code))
		}
		if errors.Is(err, protocol.ErrProtocolNotSupported) {
			c.status.Store(422)
		}
		if errors.Is(err, inet.ErrVehicleNotAwake) {
			return protocol.NewError("vehicle unavailable", !handshake, false)
		}
		if !handshake {
			if errors.As(err, &upstream) && upstream.Code >= 400 && upstream.Code < 500 && upstream.Code != 408 {
				return protocol.NewError(upstream.Message, false, false)
			}
			if errors.Is(err, protocol.ErrProtocolNotSupported) {
				return err
			}
			return protocol.NewError("signed command response unavailable", true, false)
		}
		return err
	}
	var response struct {
		Payload []byte `json:"response"`
	}
	if json.Unmarshal(body, &response) != nil || len(response.Payload) == 0 {
		return protocol.NewError("invalid Fleet response", !handshake, false)
	}
	if !handshake && c.diagnostics != nil {
		c.diagnostics.response(response.Payload)
	}
	select {
	case c.inbox <- response.Payload:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

type statusTransport struct {
	base   http.RoundTripper
	record *atomic.Int32
}

func (t statusTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	base := t.base
	if base == nil {
		base = http.DefaultTransport
	}
	response, err := base.RoundTrip(req)
	if response != nil {
		t.record.Store(int32(response.StatusCode))
	}
	return response, err
}
func newVCPSender(key protocol.ECDHPrivateKey, config configuration) sender {
	transport := &http.Transport{TLSHandshakeTimeout: time.Duration(config.TLSHandshakeTimeoutMs) * time.Millisecond, MaxIdleConnsPerHost: 2, IdleConnTimeout: 25 * time.Second}
	client := &http.Client{Transport: transport, Timeout: time.Duration(config.VCPRequestTimeoutMs) * time.Millisecond, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	return func(ctx context.Context, vin, bearer, waypoints string) (reply result) {
		diagnostics := &vcpDiagnostics{}
		defer func() { reply.VCPDiagnostics = diagnostics }()
		conn := &fleetConnector{diagnostics: diagnostics, origin: config.FleetAPIOrigin, client: client, vin: vin, bearer: bearer, inbox: make(chan []byte, connector.BufferSize)}
		car, err := vehicle.NewVehicle(conn, key, nil)
		if err != nil {
			return result{Error: "PROXY_KEY_INVALID", FailureStage: "PROXY"}
		}
		defer car.Disconnect()
		if err = car.Connect(ctx); err == nil {
			err = car.StartSession(ctx, []universal.Domain{universal.Domain_DOMAIN_INFOTAINMENT})
		}
		if err != nil {
			return normalized(err, false, int(conn.status.Load()), "VCP_SESSION")
		}
		err = car.NavigateToWaypoints(ctx, waypoints)
		if err != nil {
			var nominal *protocol.NominalError
			if errors.As(err, &nominal) {
				diagnostics.ActionStatus = carserver.OperationStatus_E_OPERATIONSTATUS_ERROR.String()
				diagnostics.ActionReason = nominal.Error()
			}
			return normalized(err, conn.attempted.Load(), int(conn.status.Load()), "TESLA_COMMAND")
		}
		diagnostics.ActionStatus = carserver.OperationStatus_E_OPERATIONSTATUS_OK.String()
		return result{SignedCommandAttempted: conn.attempted.Load(), TeslaHTTPStatus: int(conn.status.Load()), Response: &commandResponse{Result: true}}
	}
}

func buildGPSExtensionAction(ext gpsExtension) ([]byte, error) {
	if ext.FieldNumber != 53 && ext.FieldNumber != 106 {
		return nil, errors.New("unsupported gps extension field")
	}
	var inner []byte
	if ext.FieldNumber == 106 {
		inner = protowire.AppendTag(inner, 1, protowire.Fixed32Type)
		inner = protowire.AppendFixed32(inner, math.Float32bits(float32(ext.Lat)))
		inner = protowire.AppendTag(inner, 2, protowire.Fixed32Type)
		inner = protowire.AppendFixed32(inner, math.Float32bits(float32(ext.Lon)))
	} else {
		inner = protowire.AppendTag(inner, 1, protowire.Fixed64Type)
		inner = protowire.AppendFixed64(inner, math.Float64bits(ext.Lat))
		inner = protowire.AppendTag(inner, 2, protowire.Fixed64Type)
		inner = protowire.AppendFixed64(inner, math.Float64bits(ext.Lon))
	}
	if ext.Order != 0 {
		inner = protowire.AppendTag(inner, 3, protowire.VarintType)
		inner = protowire.AppendVarint(inner, uint64(ext.Order))
	}
	var vehicleAction []byte
	vehicleAction = protowire.AppendTag(vehicleAction, protowire.Number(ext.FieldNumber), protowire.BytesType)
	vehicleAction = protowire.AppendBytes(vehicleAction, inner)

	var action []byte
	action = protowire.AppendTag(action, 2, protowire.BytesType)
	action = protowire.AppendBytes(action, vehicleAction)
	return action, nil
}

func newVCPExtendedSender(key protocol.ECDHPrivateKey, config configuration) extendedSender {
	transport := &http.Transport{TLSHandshakeTimeout: time.Duration(config.TLSHandshakeTimeoutMs) * time.Millisecond, MaxIdleConnsPerHost: 2, IdleConnTimeout: 25 * time.Second}
	client := &http.Client{Transport: transport, Timeout: time.Duration(config.VCPRequestTimeoutMs) * time.Millisecond, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	return func(ctx context.Context, vin, bearer string, req vcpCommandRequest) (reply result) {
		diagnostics := &vcpDiagnostics{}
		defer func() { reply.VCPDiagnostics = diagnostics }()
		conn := &fleetConnector{diagnostics: diagnostics, origin: config.FleetAPIOrigin, client: client, vin: vin, bearer: bearer, inbox: make(chan []byte, connector.BufferSize)}
		car, err := vehicle.NewVehicle(conn, key, nil)
		if err != nil {
			return result{Error: "PROXY_KEY_INVALID", FailureStage: "PROXY"}
		}
		defer car.Disconnect()
		if err = car.Connect(ctx); err == nil {
			err = car.StartSession(ctx, []universal.Domain{universal.Domain_DOMAIN_INFOTAINMENT})
		}
		if err != nil {
			return normalized(err, false, int(conn.status.Load()), "VCP_SESSION")
		}
		if req.GPSExtension != nil {
			encoded, encErr := buildGPSExtensionAction(*req.GPSExtension)
			if encErr != nil {
				return result{Error: "PROXY_INVALID_REQUEST", FailureStage: "PROXY"}
			}
			responsePayload, sendErr := car.Send(ctx, universal.Domain_DOMAIN_INFOTAINMENT, encoded, connector.AuthMethodHMAC)
			if sendErr != nil {
				var nominal *protocol.NominalError
				if errors.As(sendErr, &nominal) {
					diagnostics.ActionStatus = carserver.OperationStatus_E_OPERATIONSTATUS_ERROR.String()
					diagnostics.ActionReason = nominal.Error()
				}
				return normalized(sendErr, conn.attempted.Load(), int(conn.status.Load()), "TESLA_COMMAND")
			}
			var response carserver.Response
			if proto.Unmarshal(responsePayload, &response) == nil {
				status := response.GetActionStatus()
				diagnostics.ActionStatus = status.GetResult().String()
				diagnostics.ActionReason = status.GetResultReason().GetPlainText()
				if status.GetResult() == carserver.OperationStatus_E_OPERATIONSTATUS_ERROR {
					return result{Error: "COMMAND_REJECTED", FailureStage: "TESLA_COMMAND", TeslaHTTPStatus: int(conn.status.Load()), SignedCommandAttempted: conn.attempted.Load()}
				}
			}
			return result{SignedCommandAttempted: conn.attempted.Load(), TeslaHTTPStatus: int(conn.status.Load()), Response: &commandResponse{Result: true}}
		}
		startSoe, arrivalSoe := int32(0), int32(0)
		if req.TripPlanOptions != nil {
			startSoe = req.TripPlanOptions.DestinationStartSoe
			arrivalSoe = req.TripPlanOptions.DestinationArrivalSoe
		}
		err = car.NavigateToWaypointsWithOptions(ctx, req.Waypoints, startSoe, arrivalSoe)
		if err != nil {
			var nominal *protocol.NominalError
			if errors.As(err, &nominal) {
				diagnostics.ActionStatus = carserver.OperationStatus_E_OPERATIONSTATUS_ERROR.String()
				diagnostics.ActionReason = nominal.Error()
			}
			return normalized(err, conn.attempted.Load(), int(conn.status.Load()), "TESLA_COMMAND")
		}
		diagnostics.ActionStatus = carserver.OperationStatus_E_OPERATIONSTATUS_OK.String()
		return result{SignedCommandAttempted: conn.attempted.Load(), TeslaHTTPStatus: int(conn.status.Load()), Response: &commandResponse{Result: true}}
	}
}
func normalized(err error, attempted bool, status int, stage string) result {
	code := "COMMAND_REJECTED"
	switch {
	case errors.Is(err, protocol.ErrKeyNotPaired):
		code = "VIRTUAL_KEY_REQUIRED"
	case errors.Is(err, protocol.ErrProtocolNotSupported) || strings.Contains(err.Error(), "Tesla Vehicle Command Protocol required"):
		code = "COMMAND_PROTOCOL_REQUIRED"
	case errors.Is(err, context.DeadlineExceeded) || status == 408:
		code = "COMMAND_TIMEOUT"
	case protocol.MayHaveSucceeded(err) || attempted && (status == 0 || status == 408 || status >= 500):
		code = "COMMAND_RESULT_UNKNOWN"
	case status == 401:
		code = "REAUTH_REQUIRED"
	case status == 403:
		code = "PERMISSION_DENIED"
	case status == 402:
		code = "PAYMENT_REQUIRED"
	case status == 421:
		code = "INCORRECT_REGION"
	case status == 429:
		code = "TESLA_RATE_LIMIT"
	}
	return result{Error: code, FailureStage: stage, TeslaHTTPStatus: status, SignedCommandAttempted: attempted}
}
