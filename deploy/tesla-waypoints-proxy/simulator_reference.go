package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/teslamotors/vehicle-command/pkg/protocol"
	vcp "github.com/teslamotors/vehicle-command/pkg/protocol/protobuf/universalmessage"
	sdk "github.com/teslamotors/vehicle-command/pkg/proxy"
	"google.golang.org/protobuf/proto"
)

type referenceRequest struct {
	ctx         context.Context
	vin, bearer string
	attempted   atomic.Bool
	status      atomic.Int32
	mu          sync.Mutex
	diagnostics vcpDiagnostics
}
type referenceTransport struct {
	liveOrigin string
	local      *url.URL
	base       http.RoundTripper
	requests   sync.Map
}

func (t *referenceTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	denied := errors.New("simulator transport rejected upstream")
	token := strings.Split(strings.TrimPrefix(req.Header.Get("Authorization"), "Bearer "), ".")
	if len(token) != 3 || req.URL.Scheme+"://"+req.URL.Host != t.liveOrigin || req.Method != "POST" || req.URL.RawQuery != "" {
		return nil, denied
	}
	registered, ok := t.requests.Load(token[0])
	if !ok {
		return nil, denied
	}
	run := registered.(*referenceRequest)
	if req.URL.Path != "/api/1/vehicles/"+run.vin+"/signed_command" {
		return nil, denied
	}
	defer req.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(req.Body, 16385))
	var input struct {
		Message []byte `json:"routable_message"`
	}
	var message vcp.RoutableMessage
	if err != nil || len(raw) > 16384 || json.Unmarshal(raw, &input) != nil || proto.Unmarshal(input.Message, &message) != nil {
		return nil, denied
	}
	if message.GetSessionInfoRequest() == nil && !run.attempted.CompareAndSwap(false, true) {
		return nil, denied
	}
	run.mu.Lock()
	run.diagnostics.request(&message)
	run.mu.Unlock()
	clone := req.Clone(run.ctx)
	clone.URL.Scheme, clone.URL.Host = t.local.Scheme, t.local.Host
	clone.Host = ""
	clone.Header.Set("Authorization", run.bearer)
	clone.Body = io.NopCloser(bytes.NewReader(raw))
	resp, err := t.base.RoundTrip(clone)
	if resp != nil {
		run.status.Store(int32(resp.StatusCode))
		if resp.StatusCode >= 300 && resp.StatusCode < 400 {
			resp.Body.Close()
			return nil, denied
		}
	}
	if resp != nil && message.GetSessionInfoRequest() == nil && resp.StatusCode == http.StatusOK {
		payload, readErr := io.ReadAll(io.LimitReader(resp.Body, 32769))
		resp.Body.Close()
		if readErr != nil || len(payload) > 32768 {
			return nil, denied
		}
		resp.Body = io.NopCloser(bytes.NewReader(payload))
		var reply struct{ Response []byte }
		if json.Unmarshal(payload, &reply) == nil && len(reply.Response) > 0 {
			run.mu.Lock()
			run.diagnostics.response(reply.Response)
			run.mu.Unlock()
		}
	}
	return resp, err
}

func newReferenceSender(key protocol.ECDHPrivateKey, c configuration) sender {
	local, _ := url.Parse(c.FleetAPIOrigin)
	t := &referenceTransport{liveOrigin: profile("live").FleetAPIOrigin, local: local, base: &http.Transport{TLSHandshakeTimeout: time.Duration(c.TLSHandshakeTimeoutMs) * time.Millisecond}}
	// SDK Account and Connector construct their own clients. This process only
	// hosts the isolated reference adapter. Every dial is mediated by this transport.
	http.DefaultTransport = t
	claims := base64.RawStdEncoding.EncodeToString([]byte(`{"aud":[],"sub":"flowad-simulator"}`))
	return func(ctx context.Context, vin, bearer string, request waypointRequest) (outcome result) {
		ctx, cancel := context.WithTimeout(ctx, time.Duration(c.VCPRequestTimeoutMs)*time.Millisecond)
		defer cancel()
		id := simulatorID("sim-reference-")
		run := &referenceRequest{ctx: ctx, vin: vin, bearer: bearer}
		defer func() {
			run.mu.Lock()
			defer run.mu.Unlock()
			diagnostics := run.diagnostics
			outcome.VCPDiagnostics = &diagnostics
		}()
		t.requests.Store(id, run)
		defer t.requests.Delete(id)
		// A fresh handler prevents sharing SDK VIN-keyed caches across test sessions.
		handler, err := sdk.New(ctx, key, 2)
		if err != nil {
			return result{Error: "COMMAND_REJECTED", FailureStage: "PROXY"}
		}
		handler.Timeout = time.Duration(c.VCPRequestTimeoutMs) * time.Millisecond
		body, _ := json.Marshal(map[string]string{"waypoints": request.Waypoints})
		req := httptest.NewRequestWithContext(ctx, http.MethodPost, "/api/1/vehicles/"+vin+"/command/"+command, bytes.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", "Bearer "+id+"."+claims+".simulator")
		writer := httptest.NewRecorder()
		handler.ServeHTTP(writer, req)
		attempted, status := run.attempted.Load(), int(run.status.Load())
		var reply struct {
			Response *commandResponse
			Error    string
		}
		_ = json.Unmarshal(writer.Body.Bytes(), &reply)
		if writer.Code == 200 && attempted && reply.Response != nil && reply.Response.Result {
			return result{SignedCommandAttempted: true, TeslaHTTPStatus: status, Response: reply.Response}
		}
		stage := "VCP_SESSION"
		if attempted {
			stage = "TESLA_COMMAND"
		}
		if writer.Code == 400 && status == 0 {
			return result{Error: "UNSUPPORTED", FailureStage: "PROXY"}
		}
		if strings.Contains(strings.ToLower(reply.Error), "key") && strings.Contains(strings.ToLower(reply.Error), "vehicle") {
			return result{Error: "VIRTUAL_KEY_REQUIRED", FailureStage: stage, SignedCommandAttempted: attempted, TeslaHTTPStatus: status}
		}
		err = errors.New("reference rejected the request")
		if ctx.Err() != nil {
			err = ctx.Err()
		}
		return normalized(err, attempted, status, stage)
	}
}
