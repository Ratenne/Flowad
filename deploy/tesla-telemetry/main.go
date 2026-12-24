package main

import (
	"bytes"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"strings"
	"time"
)

type telemetryDatum struct {
	Key   string          `json:"key"`
	Value json.RawMessage `json:"value"`
}

type fleetTelemetryEvent struct {
	VIN       string           `json:"vin"`
	CreatedAt string           `json:"createdAt"`
	Data      []telemetryDatum `json:"data"`
}

type normalizedPayload struct {
	VIN            string  `json:"vin"`
	Lat            float64 `json:"lat"`
	Lon            float64 `json:"lon"`
	AccuracyMeters float64 `json:"accuracyMeters"`
	GpsState       bool    `json:"gpsState"`
	TimestampMs    int64   `json:"timestampMs"`
}

type locationWrapper struct {
	LocationValue struct {
		Latitude  float64 `json:"latitude"`
		Longitude float64 `json:"longitude"`
	} `json:"locationValue"`
}

type floatWrapper struct {
	DoubleValue float64 `json:"doubleValue"`
	FloatValue  float64 `json:"floatValue"`
	StringValue string  `json:"stringValue"`
}

type boolWrapper struct {
	BooleanValue bool `json:"booleanValue"`
}

func parseLocation(raw json.RawMessage) (float64, float64, bool) {
	var wrapped locationWrapper
	if err := json.Unmarshal(raw, &wrapped); err == nil {
		if wrapped.LocationValue.Latitude != 0 || wrapped.LocationValue.Longitude != 0 {
			return wrapped.LocationValue.Latitude, wrapped.LocationValue.Longitude, true
		}
	}
	var flat struct {
		Latitude  float64 `json:"latitude"`
		Longitude float64 `json:"longitude"`
	}
	if err := json.Unmarshal(raw, &flat); err == nil {
		if flat.Latitude != 0 || flat.Longitude != 0 {
			return flat.Latitude, flat.Longitude, true
		}
	}
	return 0, 0, false
}

func parseFloat(raw json.RawMessage) (float64, bool) {
	var f float64
	if err := json.Unmarshal(raw, &f); err == nil {
		return f, true
	}
	var w floatWrapper
	if err := json.Unmarshal(raw, &w); err == nil {
		if w.DoubleValue != 0 {
			return w.DoubleValue, true
		}
		if w.FloatValue != 0 {
			return w.FloatValue, true
		}
	}
	return 0, false
}

func parseBool(raw json.RawMessage) (bool, bool) {
	var b bool
	if err := json.Unmarshal(raw, &b); err == nil {
		return b, true
	}
	var w boolWrapper
	if err := json.Unmarshal(raw, &w); err == nil {
		return w.BooleanValue, true
	}
	return false, false
}

func extractNormalized(ev fleetTelemetryEvent) (normalizedPayload, bool) {
	out := normalizedPayload{
		VIN:            strings.TrimSpace(ev.VIN),
		AccuracyMeters: 10,
		GpsState:       true,
		TimestampMs:    time.Now().UnixMilli(),
	}
	if out.VIN == "" {
		return out, false
	}
	if ts, err := time.Parse(time.RFC3339Nano, ev.CreatedAt); err == nil {
		out.TimestampMs = ts.UnixMilli()
	}
	hasLocation := false
	for _, d := range ev.Data {
		switch d.Key {
		case "Location":
			if lat, lon, ok := parseLocation(d.Value); ok {
				out.Lat = lat
				out.Lon = lon
				hasLocation = true
			}
		case "GpsState":
			if v, ok := parseBool(d.Value); ok {
				out.GpsState = v
			}
		case "GpsAccuracyMeters":
			if v, ok := parseFloat(d.Value); ok && v >= 0 {
				out.AccuracyMeters = v
			}
		}
	}
	return out, hasLocation
}

func signBody(body []byte, secret string) string {
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write(body)
	return hex.EncodeToString(mac.Sum(nil))
}

func newHandler(workerURL, webhookSecret string, httpClient *http.Client) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/healthz", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("ok"))
	})
	mux.HandleFunc("/telemetry-ingest", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		raw, err := io.ReadAll(io.LimitReader(r.Body, 1<<20))
		if err != nil {
			http.Error(w, "bad body", http.StatusBadRequest)
			return
		}
		var ev fleetTelemetryEvent
		if err := json.Unmarshal(raw, &ev); err != nil {
			http.Error(w, "invalid json", http.StatusBadRequest)
			return
		}
		payload, ok := extractNormalized(ev)
		if !ok {
			w.WriteHeader(http.StatusAccepted)
			_, _ = w.Write([]byte(`{"forwarded":false,"reason":"no_location"}`))
			return
		}
		bodyBytes, err := json.Marshal(payload)
		if err != nil {
			http.Error(w, "marshal error", http.StatusInternalServerError)
			return
		}
		req, err := http.NewRequestWithContext(r.Context(), http.MethodPost, workerURL, bytes.NewReader(bodyBytes))
		if err != nil {
			http.Error(w, "forward request error", http.StatusInternalServerError)
			return
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-Flowad-Telemetry-Signature", signBody(bodyBytes, webhookSecret))
		resp, err := httpClient.Do(req)
		if err != nil {
			http.Error(w, fmt.Sprintf("worker forward failed: %v", err), http.StatusBadGateway)
			return
		}
		defer resp.Body.Close()
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(resp.StatusCode)
		_, _ = io.Copy(w, io.LimitReader(resp.Body, 64<<10))
	})
	return mux
}

func main() {
	addr := os.Getenv("LISTEN_ADDR")
	if addr == "" {
		addr = ":8088"
	}
	workerURL := strings.TrimSpace(os.Getenv("WORKER_TELEMETRY_URL"))
	secret := strings.TrimSpace(os.Getenv("TELEMETRY_WEBHOOK_SECRET"))
	if workerURL == "" || secret == "" {
		log.Fatal("WORKER_TELEMETRY_URL and TELEMETRY_WEBHOOK_SECRET are required")
	}
	client := &http.Client{Timeout: 8 * time.Second}
	log.Printf("flowad-tesla-telemetry forwarder listening on %s", addr)
	log.Fatal(http.ListenAndServe(addr, newHandler(workerURL, secret, client)))
}
