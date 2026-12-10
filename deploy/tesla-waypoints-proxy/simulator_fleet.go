package main

import (
	"crypto/ecdh"
	"crypto/hmac"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"io"
	"log"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	vcp "github.com/teslamotors/vehicle-command/pkg/protocol/protobuf/universalmessage"
)

type fakeTrace struct {
	SessionMs    *float64 `json:"sessionMs,omitempty"`
	SignatureMs  *float64 `json:"signatureMs,omitempty"`
	ProtobufMs   *float64 `json:"protobufMs,omitempty"`
	NavigationMs *float64 `json:"navigationMs,omitempty"`
	Handshakes   int      `json:"handshakes"`
	Attempts     int      `json:"attempts"`
	HMACVerified bool     `json:"hmacVerified"`
	Protobuf     string   `json:"protobuf,omitempty"`
	Error        string   `json:"error,omitempty"`
	DurationMs   int64    `json:"durationMs"`
}
type fakeVehicle struct {
	VIN            string    `json:"vin"`
	Name           string    `json:"name"`
	State          string    `json:"state"`
	Battery        int       `json:"battery"`
	Charging       bool      `json:"charging"`
	Range          float64   `json:"rangeKm"`
	Latitude       float64   `json:"latitude"`
	Longitude      float64   `json:"longitude"`
	Paired         bool      `json:"paired"`
	Waypoints      []string  `json:"waypoints"`
	Destination    string    `json:"destination"`
	NavigationWire string    `json:"navigationWire"`
	Count          int       `json:"commandCount"`
	Scenario       string    `json:"scenario"`
	Trace          fakeTrace `json:"trace"`
	key            *ecdh.PrivateKey
	sessions       map[vcp.Domain]*vehicleSession
}

func (v *fakeVehicle) updateNavigation(wire string) {
	v.NavigationWire = wire
	v.Waypoints = strings.Split(wire, ",")
	if _, err := validateDirectWaypoints(wire, "RAW_COORDINATES"); err == nil {
		tokens := separator.Split(wire, -1)
		v.Waypoints = make([]string, 0, len(tokens)/2)
		for i := 0; i < len(tokens); i += 2 {
			v.Waypoints = append(v.Waypoints, tokens[i]+","+tokens[i+1])
		}
	}
	v.Destination = v.Waypoints[len(v.Waypoints)-1]
	v.Count++
}

type fakeAccount struct {
	access, refresh     string
	validUntil, expires time.Time
	vehicles            map[string]*fakeVehicle
	refreshScenario     string
}
type fakeGrant struct {
	expires  time.Time
	redirect string
}
type fakeFleet struct {
	mu       sync.Mutex
	accounts []*fakeAccount
	codes    map[string]fakeGrant
	secret   string
	key      []byte
	audience string
}

func simulatorID(prefix string) string {
	return prefix + base64.RawURLEncoding.EncodeToString(randBytes())
}
func (a *fakeAccount) rotate() {
	a.access = simulatorID("sim-access-")
	a.refresh = simulatorID("sim-refresh-")
	a.validUntil = time.Now().Add(15 * time.Minute)
	a.expires = time.Now().Add(2 * time.Hour)
}
func fakeRespond(w http.ResponseWriter, status int, value any) {
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}
func fakeError(w http.ResponseWriter, status int, code string) {
	fakeRespond(w, status, map[string]any{"error": code, "response": nil})
}
func fakeResponse(w http.ResponseWriter, value any) {
	fakeRespond(w, 200, map[string]any{"response": value})
}
func fakeDecode(r *http.Request, value any) bool {
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	return dec.Decode(value) == nil && dec.Decode(new(any)) == io.EOF
}
func (f *fakeFleet) prune() {
	now := time.Now()
	for k, g := range f.codes {
		if now.After(g.expires) {
			delete(f.codes, k)
		}
	}
	kept := f.accounts[:0]
	for _, a := range f.accounts {
		if now.Before(a.expires) {
			kept = append(kept, a)
		}
	}
	clear(f.accounts[len(kept):])
	f.accounts = kept
}
func (f *fakeFleet) tokens(w http.ResponseWriter, r *http.Request) {
	if r.ParseForm() != nil || r.PostForm.Get("client_id") != "flowad-simulator" {
		fakeError(w, 400, "invalid_request")
		return
	}
	switch r.PostForm.Get("grant_type") {
	case "authorization_code":
		if !hmac.Equal([]byte(r.PostForm.Get("client_secret")), []byte(f.secret)) || r.PostForm.Get("audience") != f.audience {
			fakeError(w, 401, "invalid_client")
			return
		}
		code := r.PostForm.Get("code")
		grant, ok := f.codes[code]
		if !ok || grant.redirect != r.PostForm.Get("redirect_uri") {
			fakeError(w, 400, "invalid_grant")
			return
		}
		delete(f.codes, code)
		if len(f.accounts) >= 64 {
			fakeError(w, 429, "rate_limit")
			return
		}
		a := &fakeAccount{vehicles: make(map[string]*fakeVehicle)}
		for index, vin := range []string{model3VIN, modelYVIN} {
			key, err := ecdh.P256().GenerateKey(rand.Reader)
			if err != nil {
				fakeError(w, 503, "unavailable")
				return
			}
			a.vehicles[vin] = &fakeVehicle{VIN: vin, Name: []string{"Virtual Tesla Model 3", "Virtual Tesla Model Y"}[index],
				State: "online", Battery: 78 - index*16, Range: 335 - float64(index)*60, Latitude: 37.5665, Longitude: 126.978, Paired: true, Scenario: "normal",
				Waypoints: []string{}, key: key, sessions: make(map[vcp.Domain]*vehicleSession)}
		}
		f.accounts = append(f.accounts, a)
		f.issue(w, a)
	case "refresh_token":
		for _, a := range f.accounts {
			if a.refresh != r.PostForm.Get("refresh_token") {
				continue
			}
			switch a.refreshScenario {
			case "refresh-transient":
				a.refreshScenario = ""
				fakeError(w, 503, "temporarily_unavailable")
				return
			case "refresh-rejected":
				a.refresh = ""
				fakeError(w, 400, "invalid_grant")
				return
			}
			f.issue(w, a)
			return
		}
		fakeError(w, 400, "invalid_grant")
	default:
		fakeError(w, 400, "unsupported_grant_type")
	}
}
func (f *fakeFleet) issue(w http.ResponseWriter, a *fakeAccount) {
	a.rotate()
	fakeRespond(w, 200, map[string]any{"access_token": a.access, "refresh_token": a.refresh, "expires_in": 900,
		"scope": "openid offline_access vehicle_device_data vehicle_location vehicle_cmds"})
}
func (v *fakeVehicle) metadata() map[string]any {
	return map[string]any{"vin": v.VIN, "id_s": v.VIN, "display_name": v.Name, "state": v.State}
}
func (f *fakeFleet) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	r.Body = http.MaxBytesReader(w, r.Body, 16384)
	f.mu.Lock()
	defer f.mu.Unlock()
	f.prune()
	switch {
	case r.Method == "GET" && r.URL.Path == "/readyz":
		fakeRespond(w, 200, map[string]bool{"ok": true})
		return
	case r.Method == "POST" && r.URL.Path == "/oauth/authorize":
		if !hmac.Equal([]byte(r.Header.Get("X-Flowad-Simulator")), []byte(f.secret)) {
			fakeError(w, 403, "forbidden")
			return
		}
		var input struct {
			RedirectURI string `json:"redirect_uri"`
		}
		if !fakeDecode(r, &input) || len(input.RedirectURI) > 256 || input.RedirectURI == "" {
			fakeError(w, 400, "invalid_request")
			return
		}
		if len(f.codes) >= 64 {
			fakeError(w, 429, "rate_limit")
			return
		}
		code := simulatorID("sim-code-")
		f.codes[code] = fakeGrant{time.Now().Add(time.Minute), input.RedirectURI}
		fakeRespond(w, 200, map[string]string{"code": code})
		return
	case r.Method == "POST" && r.URL.Path == "/oauth/token":
		f.tokens(w, r)
		return
	}
	bearer := r.Header.Get("Authorization")
	var account *fakeAccount
	if virtualBearer(bearer) {
		for _, a := range f.accounts {
			if "Bearer "+a.access == bearer && time.Now().Before(a.validUntil) {
				account = a
				break
			}
		}
	}
	if account == nil {
		fakeError(w, 401, "invalid_token")
		return
	}
	if r.Method == "GET" && r.URL.Path == "/api/1/vehicles" {
		fakeResponse(w, []any{account.vehicles[model3VIN].metadata(), account.vehicles[modelYVIN].metadata()})
		return
	}
	parts := strings.Split(strings.TrimPrefix(r.URL.Path, "/api/1/vehicles/"), "/")
	v := account.vehicles[parts[0]]
	if !strings.HasPrefix(r.URL.Path, "/api/1/vehicles/") || v == nil {
		fakeError(w, 404, "vehicle unavailable")
		return
	}
	tail := strings.Join(parts[1:], "/")
	switch {
	case r.Method == "GET" && tail == "":
		fakeResponse(w, v.metadata())
	case r.Method == "GET" && (tail == "vehicle_data" || tail == "vehicle_data_cached"):
		if tail == "vehicle_data" && v.State != "online" {
			fakeError(w, 408, "vehicle unavailable")
			return
		}
		data := v.metadata()
		charging := "Disconnected"
		if v.Charging {
			charging = "Charging"
		}
		data["charge_state"] = map[string]any{"battery_level": v.Battery, "est_battery_range": v.Range / 1.609344, "charging_state": charging, "timestamp": time.Now().UnixMilli()}
		if tail == "vehicle_data" {
			data["drive_state"] = map[string]any{"latitude": v.Latitude, "longitude": v.Longitude, "timestamp": time.Now().UnixMilli()}
		}
		fakeResponse(w, data)
	case r.Method == "GET" && tail == "simulator":
		fakeResponse(w, v)
	case r.Method == "POST" && tail == "simulator":
		if !hmac.Equal([]byte(r.Header.Get("X-Flowad-Simulator")), []byte(f.secret)) {
			fakeError(w, 403, "forbidden")
			return
		}
		f.update(w, r, v, account)
	case r.Method == "POST" && tail == "signed_command":
		f.signed(w, r, v, account)
	case r.Method == "POST" && (tail == "command/navigation_gps_request" || tail == "command/navigation_waypoints_request"):
		if v.VIN == model3VIN {
			fakeError(w, 400, "Tesla Vehicle Command Protocol required")
			return
		}
		if v.State != "online" {
			fakeError(w, 408, "vehicle unavailable")
			return
		}
		if tail == "command/navigation_waypoints_request" {
			raw, err := io.ReadAll(r.Body)
			wire, parseErr := parseWaypoints(raw)
			if err != nil || parseErr != nil {
				fakeError(w, 400, "invalid_command")
				return
			}
			v.updateNavigation(wire)
		} else {
			var point struct {
				Lat   float64 `json:"lat"`
				Lon   float64 `json:"lon"`
				Order int     `json:"order"`
			}
			if !fakeDecode(r, &point) || point.Lat < -90 || point.Lat > 90 || point.Lon < -180 || point.Lon > 180 || point.Order != 1 {
				fakeError(w, 400, "invalid_command")
				return
			}
			v.updateNavigation(strconv.FormatFloat(point.Lat, 'f', 6, 64) + " " + strconv.FormatFloat(point.Lon, 'f', 6, 64))
		}
		fakeResponse(w, map[string]bool{"result": true})
	default:
		fakeError(w, 404, "unknown_endpoint")
	}
}
func (f *fakeFleet) update(w http.ResponseWriter, r *http.Request, v *fakeVehicle, a *fakeAccount) {
	var input struct {
		State      *string  `json:"state"`
		Battery    *int     `json:"battery"`
		Charging   *bool    `json:"charging"`
		Range      *float64 `json:"rangeKm"`
		Latitude   *float64 `json:"latitude"`
		Longitude  *float64 `json:"longitude"`
		Paired     *bool    `json:"paired"`
		Scenario   *string  `json:"scenario"`
		Reset      bool     `json:"reset"`
		ClearTrace bool     `json:"clearTrace"`
	}
	if !fakeDecode(r, &input) || input.State != nil && *input.State != "online" && *input.State != "offline" && *input.State != "asleep" ||
		input.Battery != nil && (*input.Battery < 0 || *input.Battery > 100) || input.Range != nil && (*input.Range < 0 || *input.Range > 1000) ||
		input.Latitude != nil && (*input.Latitude < -90 || *input.Latitude > 90) || input.Longitude != nil && (*input.Longitude < -180 || *input.Longitude > 180) {
		fakeError(w, 400, "invalid_request")
		return
	}
	if input.Scenario != nil {
		switch *input.Scenario {
		case "normal", "401", "403", "429", "500", "503", "timeout", "bad-vcp-hmac", "bad-protobuf", "lost-response":
			v.Scenario = *input.Scenario
		case "token-expired", "refresh-transient", "refresh-rejected":
			v.Scenario = "normal"
			a.refreshScenario = *input.Scenario
			a.validUntil = time.Now()
		default:
			fakeError(w, 400, "invalid_scenario")
			return
		}
	}
	if input.State != nil {
		v.State = *input.State
	}
	if input.Battery != nil {
		v.Battery = *input.Battery
	}
	if input.Charging != nil {
		v.Charging = *input.Charging
	}
	if input.Range != nil {
		v.Range = *input.Range
	}
	if input.Latitude != nil {
		v.Latitude = *input.Latitude
	}
	if input.Longitude != nil {
		v.Longitude = *input.Longitude
	}
	if input.Paired != nil {
		v.Paired = *input.Paired
		clear(v.sessions)
	}
	if input.ClearTrace {
		v.Trace = fakeTrace{}
	}
	if input.Reset {
		v.Count = 0
		v.Waypoints = []string{}
		v.Destination = ""
		v.NavigationWire = ""
		v.Trace = fakeTrace{}
		v.Scenario = "normal"
		clear(v.sessions)
		a.refreshScenario = ""
	}
	fakeResponse(w, v)
}
func (f *fakeFleet) signed(w http.ResponseWriter, r *http.Request, v *fakeVehicle, a *fakeAccount) {
	if v.State != "online" {
		fakeError(w, 408, "vehicle unavailable")
		return
	}
	var input struct {
		Message []byte `json:"routable_message"`
	}
	if !fakeDecode(r, &input) {
		fakeError(w, 400, "invalid_routable_message")
		return
	}
	if status, err := strconv.Atoi(v.Scenario); err == nil {
		if status == 401 {
			a.validUntil = time.Now()
		}
		if status == 429 {
			w.Header().Set("Retry-After", "3")
		}
		fakeError(w, status, "simulated_fleet_error")
		return
	}
	if v.Scenario == "timeout" {
		f.waitForDisconnect(r)
		return
	}
	start, count := time.Now(), v.Count
	wire, code := v.handleVCP(input.Message, f.key)
	v.Trace.Error = code
	v.Trace.DurationMs += time.Since(start).Milliseconds()
	if v.Scenario == "lost-response" && v.Count > count {
		f.waitForDisconnect(r)
		return
	}
	if wire == nil {
		fakeError(w, 400, code)
		return
	}
	fakeResponse(w, wire)
}
func (f *fakeFleet) waitForDisconnect(r *http.Request) {
	f.mu.Unlock()
	defer f.mu.Lock()
	select {
	case <-r.Context().Done():
	case <-time.After(12 * time.Second):
	}
}
func runFakeFleet(port string, c configuration) {
	secret := os.Getenv("TESLA_SIMULATOR_FLEET_SECRET")
	raw, err := base64.RawURLEncoding.DecodeString(os.Getenv("TESLA_SIMULATOR_PAIRED_PUBLIC_KEY"))
	if _, keyErr := ecdh.P256().NewPublicKey(raw); keyErr != nil || err != nil || len(secret) < 32 {
		log.Fatal("configure simulator Fleet secret and paired public key")
	}
	service := &fakeFleet{secret: secret, key: raw, audience: c.OAuthAudience, codes: make(map[string]fakeGrant)}
	server := http.Server{Addr: simulatorListenAddress(port, c), Handler: service, ReadHeaderTimeout: 4 * time.Second, ReadTimeout: 8 * time.Second, WriteTimeout: 15 * time.Second, MaxHeaderBytes: 16 << 10}
	log.Fatal(server.ListenAndServe())
}
