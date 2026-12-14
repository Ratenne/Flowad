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
	SessionRequests int                        `json:"sessionRequests"`
	SignedActions   int                        `json:"signedActions"`
	AuthMethod      string                     `json:"authMethod,omitempty"`
	RequestFlags    uint32                     `json:"requestFlags,omitempty"`
	CommandBytes    int                        `json:"commandBytes,omitempty"`
	ResponseBytes   int                        `json:"responseBytes"`
	ResponseFault   int32                      `json:"responseFault"`
	Decoded         *decodedNavigationResponse `json:"decoded,omitempty"`
}

type decodedNavigationResponse struct {
	DecodeStatus   string `json:"decodeStatus"`
	EnvelopeStatus *int32 `json:"envelopeOperationStatus,omitempty"`
	EnvelopeFault  *int32 `json:"envelopeFault,omitempty"`
	ActionStatus   *int32 `json:"actionStatus,omitempty"`
	ResponseAuth   string `json:"responseAuth"`
	encrypted      bool
}

// The command preview and the signed send use the same Action encoding.
func marshalMatrixAction(request waypointRequest) ([]byte, error) {
	if request.TestCase == "T-06D" {
		if err := validateMatrixRequest(request); err != nil {
			return nil, err
		}
		// Teslemetry NavigationGpsRequest: VehicleAction tag 53, fixed64 lat/lon at 1/2.
		// Order 0 (Replace) is the proto3 default and is omitted on the wire.
		var gps []byte
		for index, value := range []float64{*request.Latitude, *request.Longitude} {
			if value != 0 {
				gps = protowire.AppendTag(gps, protowire.Number(index+1), protowire.Fixed64Type)
				gps = protowire.AppendFixed64(gps, math.Float64bits(value))
			}
		}
		vehicleAction := protowire.AppendBytes(protowire.AppendTag(nil, 53, protowire.BytesType), gps)
		return protowire.AppendBytes(protowire.AppendTag(nil, 2, protowire.BytesType), vehicleAction), nil
	}
	waypoints := &carserver.NavigationWaypointsRequest{Waypoints: request.Waypoints}
	if options := request.TripPlan; options != nil {
		waypoints.TripPlanOptions = &carserver.NavigationWaypointsRequest_TripPlanOptions{
			DestinationStartSoe: options.StartSOE, DestinationArrivalSoe: options.ArrivalSOE,
		}
	}
	return proto.Marshal(&carserver.Action{ActionMsg: &carserver.Action_VehicleAction{
		VehicleAction: &carserver.VehicleAction{VehicleActionMsg: &carserver.VehicleAction_NavigationWaypointsRequest{NavigationWaypointsRequest: waypoints}},
	}})
}

func decodeMatrixAction(data []byte, decoded *decodedNavigationResponse) error {
	if decoded.encrypted {
		decoded.ResponseAuth = "VERIFIED"
	} else {
		decoded.ResponseAuth = "UNVERIFIED_PLAINTEXT"
	}
	response := &carserver.Response{}
	if err := proto.Unmarshal(data, response); err != nil {
		decoded.DecodeStatus = "FAILED"
		return protocol.NewError("invalid CarServer response", true, false)
	}
	if response.ActionStatus == nil {
		decoded.DecodeStatus = "MISSING_ACTION_STATUS"
		return protocol.NewError("missing CarServer ActionStatus", true, false)
	}
	result := int32(response.ActionStatus.Result)
	decoded.ActionStatus = &result
	decoded.DecodeStatus = "DECODED"
	switch response.ActionStatus.Result {
	case carserver.OperationStatus_E_OPERATIONSTATUS_OK:
		return nil
	case carserver.OperationStatus_E_OPERATIONSTATUS_ERROR:
		return protocol.NewError("CarServer rejected navigation", false, false)
	default:
		return protocol.NewError("unrecognized CarServer action status", true, false)
	}
}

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
		d.ResponseFault = int32(m.GetSignedMessageStatus().GetSignedMessageFault())
		if decoded := d.Decoded; decoded != nil {
			decoded.encrypted = m.GetSignatureData().GetAES_GCM_ResponseData() != nil
			if status := m.GetSignedMessageStatus(); status != nil {
				operation, fault := int32(status.OperationStatus), int32(status.SignedMessageFault)
				decoded.EnvelopeStatus, decoded.EnvelopeFault = &operation, &fault
			}
		}
	} else if d.Decoded != nil {
		d.Decoded.DecodeStatus = "FAILED"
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
		if errors.Is(err, protocol.ErrProtocolNotSupported) && (c.diagnostics == nil || c.diagnostics.Decoded == nil) {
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
		if !handshake && c.diagnostics != nil && c.diagnostics.Decoded != nil {
			c.diagnostics.Decoded.DecodeStatus = "FAILED"
		}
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
	return func(ctx context.Context, vin, bearer string, request waypointRequest) (reply result) {
		diagnostics := &vcpDiagnostics{}
		var action []byte
		if request.TestCase != "" {
			diagnostics.Decoded = &decodedNavigationResponse{DecodeStatus: "NOT_AVAILABLE", ResponseAuth: "UNKNOWN"}
			var err error
			action, err = marshalMatrixAction(request)
			if err != nil {
				return result{Error: "PROXY_INVALID_REQUEST", FailureStage: "PROXY"}
			}
		}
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
		if request.TestCase != "" {
			var payload []byte
			payload, err = car.Send(ctx, universal.Domain_DOMAIN_INFOTAINMENT, action, connector.AuthMethodHMAC)
			if err == nil {
				err = decodeMatrixAction(payload, diagnostics.Decoded)
			}
		} else if opts := request.TripPlan; opts != nil {
			err = car.NavigateToWaypointsWithOptions(ctx, request.Waypoints, opts.StartSOE, opts.ArrivalSOE)
		} else {
			err = car.NavigateToWaypoints(ctx, request.Waypoints)
		}
		if err != nil {
			return normalized(err, conn.attempted.Load(), int(conn.status.Load()), "TESLA_COMMAND")
		}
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
