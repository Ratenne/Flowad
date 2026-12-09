package main

import (
	"bytes"
	"context"
	"io"
	"net/http"
	"strings"

	"github.com/teslamotors/vehicle-command/pkg/account"
	"github.com/teslamotors/vehicle-command/pkg/protocol"
	universal "github.com/teslamotors/vehicle-command/pkg/protocol/protobuf/universalmessage"
	"github.com/teslamotors/vehicle-command/pkg/proxy"
	"github.com/teslamotors/vehicle-command/pkg/vcpobserve"
)

func newReferenceSender(key protocol.ECDHPrivateKey) (referenceSender, error) {
	// Same handler as cmd/tesla-http-proxy. The authenticated outer service
	// calls it in-process so the SDK's other endpoints have no listener.
	handler, err := proxy.New(context.Background(), key, 128)
	if err != nil {
		return nil, err
	}
	return func(ctx context.Context, vin, bearer string, body []byte) result {
		trace := newTrace(referenceImplementation, universal.Domain_DOMAIN_VEHICLE_SECURITY, universal.Domain_DOMAIN_INFOTAINMENT)
		acct, accountErr := account.New(strings.TrimPrefix(bearer, "Bearer "), "")
		if accountErr != nil {
			trace.data.FailureStage = "PROXY"
			return result{Error: "REAUTH_REQUIRED", FailureStage: "PROXY", VCPDiagnostics: &trace.data}
		}
		if "https://"+acct.Host != fleetOrigin {
			trace.data.FailureStage = "PROXY"
			return result{Error: "INCORRECT_REGION", FailureStage: "PROXY", VCPDiagnostics: &trace.data}
		}
		path := "/api/1/vehicles/" + vin + "/command/" + command
		req, _ := http.NewRequestWithContext(vcpobserve.WithObserver(ctx, trace), http.MethodPost, path, bytes.NewReader(body))
		req.Header.Set("Authorization", bearer)
		req.Header.Set("Content-Type", "application/json")
		// The SDK can return unredacted upstream errors. Its public status and
		// JSON are generated from the observed SDK result instead.
		handler.ServeHTTP(discardResponse{header: make(http.Header), Writer: io.Discard}, req)
		return trace.result(ctx)
	}, nil
}

type discardResponse struct {
	header http.Header
	io.Writer
}

func (w discardResponse) Header() http.Header { return w.header }
func (discardResponse) WriteHeader(int)       {}
