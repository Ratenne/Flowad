package main

import (
	"bytes"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestTelemetryIngestSignsAndForwards(t *testing.T) {
	const secret = "test-webhook-secret"
	var gotSig string
	var gotBody []byte
	worker := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotSig = r.Header.Get("X-Flowad-Telemetry-Signature")
		gotBody, _ = io.ReadAll(r.Body)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true,"action":"TRACKING"}`))
	}))
	defer worker.Close()

	handler := newHandler(worker.URL, secret, worker.Client())
	event := map[string]any{
		"vin":       "5YJ3E1EA7MF000001",
		"createdAt": time.Now().UTC().Format(time.RFC3339Nano),
		"data": []map[string]any{
			{"key": "Location", "value": map[string]any{"locationValue": map[string]any{"latitude": 35.86876, "longitude": 128.67192}}},
			{"key": "GpsState", "value": map[string]any{"booleanValue": true}},
			{"key": "GpsAccuracyMeters", "value": map[string]any{"doubleValue": 4.5}},
		},
	}
	raw, _ := json.Marshal(event)
	req := httptest.NewRequest(http.MethodPost, "/telemetry-ingest", bytes.NewReader(raw))
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", rec.Code, rec.Body.String())
	}
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write(gotBody)
	expectedSig := hex.EncodeToString(mac.Sum(nil))
	if gotSig != expectedSig {
		t.Fatalf("signature mismatch: got %q want %q", gotSig, expectedSig)
	}
	var forwarded normalizedPayload
	if err := json.Unmarshal(gotBody, &forwarded); err != nil {
		t.Fatalf("invalid forwarded json: %v", err)
	}
	if forwarded.VIN != "5YJ3E1EA7MF000001" || !forwarded.GpsState || forwarded.AccuracyMeters != 4.5 {
		t.Fatalf("unexpected forwarded payload: %+v", forwarded)
	}
}

func TestTelemetryIngestSkipsWithoutLocation(t *testing.T) {
	handler := newHandler("http://127.0.0.1:1", "secret", http.DefaultClient)
	req := httptest.NewRequest(http.MethodPost, "/telemetry-ingest", bytes.NewBufferString(`{"vin":"5YJ3E1EA7MF000001","data":[]}`))
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusAccepted {
		t.Fatalf("expected 202, got %d", rec.Code)
	}
}
