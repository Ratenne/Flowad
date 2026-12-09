package main

import (
	"context"
	"crypto/ecdh"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"os/signal"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/teslamotors/vehicle-command/pkg/protocol"
)

const (
	build          = "flowad-vcp-2"
	referenceBuild = "flowad-vcp-reference-1"
	sdkCommit      = "281b3a70caaef258e2f7dfe0136a2a192b8cb017"
	command        = "navigation_waypoints_request"
	authWindow     = 45 * time.Second
)

var (
	commandPath = regexp.MustCompile("^/api/1/vehicles/([A-HJ-NPR-Z0-9]{17})/command/" + command + "$")
	opaque      = regexp.MustCompile("^[A-Za-z0-9_-]{43}$")
	placeID     = regexp.MustCompile("^refId:[A-Za-z0-9_-]{10,512}$")
)

type result struct {
	UnobservedAction       bool             `json:"-"`
	Error                  string           `json:"error,omitempty"`
	FailureStage           string           `json:"failureStage,omitempty"`
	TeslaHTTPStatus        int              `json:"teslaHttpStatus,omitempty"`
	SignedCommandAttempted bool             `json:"signedCommandAttempted"`
	VCPDiagnostics         *vcpDiagnostics  `json:"vcpDiagnostics,omitempty"`
	Response               *commandResponse `json:"response,omitempty"`
}
type commandResponse struct {
	Result bool `json:"result"`
}
type sender func(context.Context, string, string, string) result
type referenceSender func(context.Context, string, string, []byte) result
type service struct {
	key          []byte
	instance     string
	keyStatus    string
	send         sender
	reference    referenceSender
	experimental bool
	python       map[string]sender
	activeVIN    sync.Map
	mu           sync.Mutex
	nonces       map[string]time.Time
	slots        chan struct{}
}

func digest(data []byte) string {
	sum := sha256.Sum256(data)
	return base64.RawURLEncoding.EncodeToString(sum[:])
}
func (s *service) mac(text string) []byte {
	mac := hmac.New(sha256.New, s.key)
	mac.Write([]byte(text))
	return mac.Sum(nil)
}
func (s *service) write(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}
func (s *service) authorize(r *http.Request, body []byte, expectedInstance string) string {
	timestamp, nonce, instance := r.Header.Get("X-Flowad-Time"), r.Header.Get("X-Flowad-Nonce"), r.Header.Get("X-Flowad-Instance")
	seconds, err := strconv.ParseInt(timestamp, 10, 64)
	now := time.Now()
	if err != nil || !opaque.MatchString(nonce) || instance != expectedInstance || seconds < now.Add(-authWindow).Unix() ||
		seconds > now.Add(authWindow).Unix() {
		return "PROXY_AUTH_FAILED"
	}
	supplied, err := base64.RawURLEncoding.DecodeString(r.Header.Get("X-Flowad-Signature"))
	proof := strings.Join([]string{"v1", r.Method, r.URL.Path, timestamp, nonce, instance, digest(body), digest([]byte(r.Header.Get("Authorization")))}, "\n")
	if err != nil || !hmac.Equal(supplied, s.mac(proof)) {
		return "PROXY_AUTH_FAILED"
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for value, until := range s.nonces {
		if !until.After(now) {
			delete(s.nonces, value)
		}
	}
	if _, used := s.nonces[nonce]; used {
		return "PROXY_REPLAY"
	}
	// This shared, bounded window limits authenticated requests as well as nonce storage.
	if len(s.nonces) >= 60 {
		return "PROXY_RATE_LIMIT"
	}
	s.nonces[nonce] = time.Unix(seconds, 0).Add(authWindow + time.Second)
	return ""
}
func (s *service) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.URL.RawQuery != "" || r.URL.EscapedPath() != r.URL.Path {
		s.write(w, 404, result{Error: "PROXY_COMMAND_UNSUPPORTED"})
		return
	}
	if r.Method == http.MethodGet && (r.URL.Path == "/healthz" || r.URL.Path == "/readyz") {
		if r.URL.Path == "/readyz" && s.keyStatus != "READY" {
			s.write(w, 503, map[string]bool{"ok": false})
			return
		}
		s.write(w, 200, map[string]bool{"ok": true})
		return
	}
	path, reference := strings.CutPrefix(r.URL.Path, "/reference")
	selectedBuild, identity := build, sdkCommit
	format := "PLACE_ID"
	var python sender
	if strings.HasPrefix(path, "/python/") && !reference {
		var profile string
		profile, path, _ = strings.Cut(strings.TrimPrefix(path, "/python/"), "/")
		path = "/" + path
		python = s.python[profile]
		if python == nil || strings.HasPrefix(path, "/trial/") {
			s.write(w, 404, result{Error: "PROXY_COMMAND_UNSUPPORTED"})
			return
		}
		selectedBuild, identity = "flowad-python-1", pythonIdentity(profile)
	}
	if reference {
		if s.reference == nil {
			s.write(w, 404, result{Error: "PROXY_COMMAND_UNSUPPORTED"})
			return
		}
		selectedBuild = referenceBuild
	}
	if strings.HasPrefix(path, "/trial/") {
		var variant string
		variant, path, _ = strings.Cut(strings.TrimPrefix(path, "/trial/"), "/")
		path = "/" + path
		switch variant {
		case "raw_coordinates", "raw_address", "raw_waypoints":
			format = strings.ToUpper(variant)
		default:
			s.write(w, 404, result{Error: "PROXY_COMMAND_UNSUPPORTED"})
			return
		}
		if !s.experimental {
			s.write(w, 404, result{Error: "PROXY_COMMAND_UNSUPPORTED"})
			return
		}
		selectedBuild = "flowad-vcp-custom-format-1"
		if reference {
			selectedBuild = "flowad-vcp-reference-format-1"
		}
	}
	capability := r.Method == http.MethodGet && path == "/capabilities"
	parts := commandPath.FindStringSubmatch(path)
	if !capability && (r.Method != http.MethodPost || parts == nil) {
		s.write(w, 404, result{Error: "PROXY_COMMAND_UNSUPPORTED"})
		return
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 9000))
	if err != nil {
		s.write(w, 413, result{Error: "PROXY_INVALID_REQUEST"})
		return
	}
	instance := s.instance
	if capability {
		instance = ""
	}
	if code := s.authorize(r, body, instance); code != "" {
		status := 403
		if code == "PROXY_RATE_LIMIT" {
			status = 429
		}
		s.write(w, status, result{Error: code, FailureStage: "PROXY"})
		return
	}
	if capability {
		nonce := r.Header.Get("X-Flowad-Nonce")
		proof := strings.Join([]string{"capability-v1", nonce, s.instance, selectedBuild, identity, command, s.keyStatus}, "\n")
		s.write(w, 200, map[string]string{"protocol": "flowad-waypoints-v1", "instance": s.instance, "build": selectedBuild, "sdkCommit": identity,
			"command": command, "keyStatus": s.keyStatus, "signature": base64.RawURLEncoding.EncodeToString(s.mac(proof))})
		return
	}
	if s.send == nil && !reference && python == nil {
		s.write(w, 503, result{Error: s.keyStatus, FailureStage: "PROXY"})
		return
	}
	bearer := r.Header.Get("Authorization")
	wire, err := parseWaypointsFormat(body, format)
	if err != nil || !strings.HasPrefix(bearer, "Bearer ") || len(bearer) <= 7 || len(bearer) > 8192 {
		s.write(w, 400, result{Error: "PROXY_INVALID_REQUEST", FailureStage: "PROXY"})
		return
	}
	select {
	case s.slots <- struct{}{}:
		defer func() { <-s.slots }()
	default:
		s.write(w, 429, result{Error: "PROXY_RATE_LIMIT", FailureStage: "PROXY"})
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 22*time.Second)
	defer cancel()
	if _, exists := s.activeVIN.LoadOrStore(parts[1], struct{}{}); exists {
		s.write(w, 429, result{Error: "PROXY_RATE_LIMIT", FailureStage: "PROXY"})
		return
	}
	defer s.activeVIN.Delete(parts[1])
	var reply result
	switch {
	case reference:
		reply = s.reference(ctx, parts[1], bearer, body)
	case python != nil:
		reply = python(ctx, parts[1], bearer, wire)
	default:
		reply = s.send(ctx, parts[1], bearer, wire)
	}
	if reply.UnobservedAction {
		s.write(w, 502, map[string]string{"error": "COMMAND_RESULT_UNKNOWN", "failureStage": "TESLA_COMMAND"})
		return
	}
	if reply.VCPDiagnostics != nil {
		reply.VCPDiagnostics.WaypointsFormat = format
	}
	s.write(w, 200, reply)
}
func parseWaypoints(body []byte) (string, error) {
	return parseWaypointsFormat(body, "PLACE_ID")
}
func parseWaypointsFormat(body []byte, format string) (string, error) {
	var input struct {
		Waypoints string `json:"waypoints"`
	}
	d := json.NewDecoder(strings.NewReader(string(body)))
	d.DisallowUnknownFields()
	if d.Decode(&input) != nil || d.Decode(&struct{}{}) != io.EOF {
		return "", errors.New("invalid JSON")
	}
	if format != "PLACE_ID" {
		return validateExperimental(input.Waypoints, format)
	}
	ids := strings.Split(input.Waypoints, ",")
	if len(ids) < 1 || len(ids) > 16 {
		return "", errors.New("invalid waypoint count")
	}
	for _, id := range ids {
		if !placeID.MatchString(id) {
			return "", errors.New("invalid place ID")
		}
	}
	return input.Waypoints, nil
}
func loadKey(file, expected string) (protocol.ECDHPrivateKey, string) {
	if file == "" {
		return nil, "PROXY_KEY_MISSING"
	}
	key, err := protocol.LoadPrivateKey(file)
	if err != nil {
		return nil, "PROXY_KEY_INVALID"
	}
	pub, err := ecdh.P256().NewPublicKey(key.PublicBytes())
	if err != nil {
		return nil, "PROXY_KEY_INVALID"
	}
	der, err := x509.MarshalPKIXPublicKey(pub)
	if err != nil {
		return nil, "PROXY_KEY_INVALID"
	}
	fingerprint := sha256.Sum256(der)
	if hex.EncodeToString(fingerprint[:]) != strings.ToLower(expected) {
		return nil, "PROXY_KEY_MISMATCH"
	}
	return key, "READY"
}
func main() {
	port := os.Getenv("PORT")
	if port == "" {
		port = "8080"
	}
	if len(os.Args) == 2 && os.Args[1] == "healthcheck" {
		client := http.Client{Timeout: 2 * time.Second}
		response, err := client.Get("http://127.0.0.1:" + port + "/readyz")
		if err != nil {
			os.Exit(1)
		}
		response.Body.Close()
		if response.StatusCode != http.StatusOK {
			os.Exit(1)
		}
		return
	}
	if len(os.Args) == 2 && os.Args[1] == "version" {
		fmt.Println(build, sdkCommit)
		return
	}
	secret, err := base64.RawURLEncoding.DecodeString(os.Getenv("TESLA_WAYPOINTS_PROXY_AUTH_SECRET"))
	if err != nil || len(secret) != 32 {
		log.Fatal("configure the 32-byte proxy authentication secret")
	}
	key, status := loadKey(os.Getenv("TESLA_VCP_KEY_FILE"), os.Getenv("TESLA_VCP_PUBLIC_KEY_SHA256"))
	s := &service{key: secret, instance: base64.RawURLEncoding.EncodeToString(randBytes()), keyStatus: status, nonces: make(map[string]time.Time), slots: make(chan struct{}, 2)}
	if key != nil {
		s.send = newVCPSender(key)
		s.experimental = os.Getenv("TESLA_WAYPOINTS_FORMATS_ENABLED") == "true"
		if os.Getenv("TESLA_WAYPOINTS_PYTHON_ENABLED") == "true" {
			s.python = loadPythonProfiles(os.Getenv("TESLA_VCP_KEY_FILE"))
		}
		if os.Getenv("TESLA_WAYPOINTS_REFERENCE_ENABLED") == "true" {
			s.reference, err = newReferenceSender(key)
			if err != nil {
				log.Print("reference handler initialization failed")
			}
		}
	}
	server := &http.Server{Addr: ":" + port, Handler: s, ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 8 * time.Second,
		WriteTimeout: 27 * time.Second, IdleTimeout: 20 * time.Second, MaxHeaderBytes: 16 << 10, ErrorLog: log.New(io.Discard, "", 0)}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	shutdownDone := make(chan struct{})
	go func() {
		defer close(shutdownDone)
		<-ctx.Done()
		shutdown, cancel := context.WithTimeout(context.Background(), 25*time.Second)
		defer cancel()
		_ = server.Shutdown(shutdown)
	}()
	log.Printf("%s key status %s", build, status)
	if err := server.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		log.Fatal("proxy failed to listen")
	}
	<-shutdownDone
}
func randBytes() []byte {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		log.Fatal("unable to initialize replay protection")
	}
	return b
}
