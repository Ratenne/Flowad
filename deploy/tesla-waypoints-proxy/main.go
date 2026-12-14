package main

import (
	"context"
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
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
	command    = "navigation_waypoints_request"
	gpsCommand = "navigation_gps_request"
	authWindow = 45 * time.Second
)

var (
	build       = profile("live").ExpectedProxyBuild
	sdkCommit   = profile("live").ExpectedSDKCommit
	commandPath = regexp.MustCompile("^/api/1/vehicles/([A-HJ-NPR-Z0-9]{17})/(command/" + command + "|trial/signed-gps)$")
	opaque      = regexp.MustCompile("^[A-Za-z0-9_-]{43}$")
	placeID     = regexp.MustCompile("^refId:[A-Za-z0-9_-]{10,512}$")
)

type result struct {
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
type tripPlanOptions struct {
	StartSOE   int32 `json:"destination_start_soe"`
	ArrivalSOE int32 `json:"destination_arrival_soe"`
}
type waypointRequest struct {
	Waypoints string           `json:"waypoints"`
	Format    string           `json:"format,omitempty"`
	TripPlan  *tripPlanOptions `json:"trip_plan_options,omitempty"`
	TestCase  string           `json:"test_case,omitempty"`
	Latitude  *float64         `json:"lat,omitempty"`
	Longitude *float64         `json:"lon,omitempty"`
	Order     *int             `json:"order,omitempty"`
}

func (w waypointRequest) isSignedGPS() bool {
	return w.TestCase == "T-06D" || w.TestCase == "T-06E"
}

type sender func(context.Context, string, string, waypointRequest) result
type service struct {
	fingerprint string
	config      configuration
	key         []byte
	instance    string
	keyStatus   string
	send        sender
	python      map[string]sender
	mu          sync.Mutex
	nonces      map[string]time.Time
	slots       chan struct{}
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
	path := r.URL.Path
	send := s.send
	pythonSDK := ""
	if strings.HasPrefix(path, "/python/") {
		version, suffix, found := strings.Cut(strings.TrimPrefix(path, "/python/"), "/")
		if !found || s.python[version] == nil {
			s.write(w, 404, result{Error: "PROXY_COMMAND_UNSUPPORTED"})
			return
		}
		pythonSDK = s.config.PythonSDKVersions[version]
		send, path = s.python[version], "/"+suffix
	}
	vcpTrial := s.config.ExpectedProxyBuild == "" || s.config.ExpectedProxyBuild != s.config.ExpectedReferenceBuild
	matrix := vcpTrial && pythonSDK == "" && (s.config.ExpectedPythonBuild == "" || s.config.ExpectedProxyBuild != s.config.ExpectedPythonBuild)
	preview := matrix && r.Method == http.MethodPost && path == "/preview/waypoints-matrix"
	gpsCapability := path == "/capabilities/gps-matrix"
	capability := r.Method == http.MethodGet && (path == "/capabilities" || path == "/capabilities/extended" ||
		vcpTrial && path == "/capabilities/vcp-trial" ||
		matrix && (path == "/capabilities/waypoints-matrix" || gpsCapability) ||
		s.config.SimulatorEnabled && (path == "/capabilities/sdk-version" || path == "/capabilities/environment"))
	parts := commandPath.FindStringSubmatch(path)
	signedGPS := parts != nil && parts[2] == "trial/signed-gps"
	if !capability && !preview && (r.Method != http.MethodPost || parts == nil || signedGPS && !matrix) {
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
		proxyBuild, commit := s.config.ExpectedProxyBuild, s.config.ExpectedSDKCommit
		if proxyBuild == "" {
			proxyBuild, commit = build, sdkCommit
		}
		if pythonSDK != "" {
			commit = pythonSDK
		}
		environment := s.config.Environment
		switch path {
		case "/capabilities/sdk-version":
			commit = "simulated-incompatible-sdk"
		case "/capabilities/environment":
			environment = "LIVE"
		}
		capabilityCommand := command
		if gpsCapability {
			capabilityCommand = gpsCommand
		}
		proof := []string{"capability-v1", nonce, s.instance, proxyBuild, commit, capabilityCommand, s.keyStatus}
		reply := map[string]string{"protocol": "flowad-waypoints-v1", "instance": s.instance, "build": proxyBuild, "sdkCommit": commit, "command": capabilityCommand, "keyStatus": s.keyStatus}
		if s.config.Environment == "SIMULATOR" || path == "/capabilities/extended" || path == "/capabilities/vcp-trial" || path == "/capabilities/waypoints-matrix" || gpsCapability || pythonSDK != "" {
			proof[0] = "capability-v2"
			proof = append(proof, environment, s.fingerprint)
			if s.fingerprint != "" {
				reply["keyFingerprint"] = s.fingerprint
			}
			reply["environment"] = environment
		}
		if path == "/capabilities/waypoints-matrix" || gpsCapability {
			proof[0] = "capability-v3"
			reply["matrix"] = "waypoints-matrix-v1"
			if gpsCapability {
				reply["matrix"] = "gps-matrix-v1"
			}
			proof = append(proof, reply["matrix"])
		}
		reply["signature"] = base64.RawURLEncoding.EncodeToString(s.mac(strings.Join(proof, "\n")))
		s.write(w, 200, reply)
		return
	}
	if preview {
		wire, err := parseWaypointRequest(body, true, true)
		if err != nil || wire.TestCase == "" || r.Header.Get("Authorization") != "" {
			s.write(w, 400, result{Error: "PROXY_INVALID_REQUEST", FailureStage: "PROXY"})
			return
		}
		action, err := marshalMatrixAction(wire)
		if err != nil {
			s.write(w, 400, result{Error: "PROXY_INVALID_REQUEST", FailureStage: "PROXY"})
			return
		}
		s.write(w, 200, map[string]any{"actionHex": fmt.Sprintf("%x", action), "actionBytes": len(action)})
		return
	}
	if send == nil {
		s.write(w, 503, result{Error: s.keyStatus, FailureStage: "PROXY"})
		return
	}
	bearer := r.Header.Get("Authorization")
	simulator := s.config.Environment == "SIMULATOR"
	if virtualVIN(parts[1]) != simulator || virtualBearer(bearer) != simulator {
		s.write(w, 403, result{Error: "PROXY_INVALID_REQUEST", FailureStage: "PROXY"})
		return
	}
	wire, err := parseWaypointRequest(body, s.config.ExpectedProxyBuild != s.config.ExpectedPythonBuild || s.config.ExpectedPythonBuild == "", vcpTrial)
	if err != nil || wire.TestCase != "" && !matrix || signedGPS != wire.isSignedGPS() ||
		!strings.HasPrefix(bearer, "Bearer ") || len(bearer) <= 7 || len(bearer) > 8192 {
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
	timeout := s.config.VCPCommandTimeoutMs
	if timeout == 0 {
		timeout = profile("live").VCPCommandTimeoutMs
	}
	ctx, cancel := context.WithTimeout(r.Context(), time.Duration(timeout)*time.Millisecond)
	defer cancel()
	s.write(w, 200, send(ctx, parts[1], bearer, wire))
}
func parseWaypoints(body []byte) (string, error) {
	input, err := parseWaypointRequest(body, false, false)
	return input.Waypoints, err
}
func parseWaypointRequest(body []byte, direct, vcpTrial bool) (waypointRequest, error) {
	var input waypointRequest
	d := json.NewDecoder(strings.NewReader(string(body)))
	d.DisallowUnknownFields()
	if d.Decode(&input) != nil || d.Decode(&struct{}{}) != io.EOF {
		return waypointRequest{}, errors.New("invalid JSON")
	}
	if input.TestCase != "" {
		if !vcpTrial {
			return waypointRequest{}, errors.New("matrix case is trial-only")
		}
		return input, validateMatrixRequest(input)
	}
	if input.Latitude != nil || input.Longitude != nil || input.Order != nil {
		return waypointRequest{}, errors.New("GPS fields require a GPS matrix case")
	}
	if opts := input.TripPlan; opts != nil && (!vcpTrial || input.Format != "" ||
		opts.StartSOE < 1 || opts.StartSOE > 100 || opts.ArrivalSOE < 1 || opts.ArrivalSOE > 100) {
		return waypointRequest{}, errors.New("invalid trip plan options")
	}
	if input.Format != "" {
		switch input.Format {
		case "RAW_COORDINATES", "RAW_ADDRESS", "RAW_WAYPOINTS":
			if direct {
				_, err := validateDirectWaypoints(input.Waypoints, input.Format)
				return input, err
			}
		case "COORDINATE_REFIDS":
			if vcpTrial {
				return input, validateCoordinateRefIDs(input.Waypoints)
			}
		}
		return waypointRequest{}, errors.New("unsupported waypoint format")
	}
	ids := strings.Split(input.Waypoints, ",")
	if len(ids) > 16 || input.TripPlan != nil && len(ids) != 2 {
		return waypointRequest{}, errors.New("invalid waypoint count")
	}
	for _, id := range ids {
		if !placeID.MatchString(id) {
			return waypointRequest{}, errors.New("invalid place ID")
		}
	}
	return input, nil
}

const simulatorKeyType = "FLOWAD SIMULATOR P256 PRIVATE KEY"

func loadKey(file, expected string) (protocol.ECDHPrivateKey, string) {
	return loadProfileKey(file, expected, false)
}

func loadProfileKey(file, expected string, simulator bool) (protocol.ECDHPrivateKey, string) {
	if file == "" {
		return nil, "PROXY_KEY_MISSING"
	}
	raw, err := os.ReadFile(file)
	if err != nil || len(raw) > 16384 {
		return nil, "PROXY_KEY_INVALID"
	}
	block, _ := pem.Decode(raw)
	if block == nil || (block.Type == simulatorKeyType) != simulator {
		return nil, "PROXY_KEY_INVALID"
	}
	var parsed any
	if block.Type == "EC PRIVATE KEY" {
		parsed, err = x509.ParseECPrivateKey(block.Bytes)
	} else {
		parsed, err = x509.ParsePKCS8PrivateKey(block.Bytes)
	}
	private, ok := parsed.(*ecdsa.PrivateKey)
	if err != nil || !ok {
		return nil, "PROXY_KEY_INVALID"
	}
	secret, err := private.ECDH()
	if err != nil || secret.Curve() != ecdh.P256() {
		return nil, "PROXY_KEY_INVALID"
	}
	key := protocol.UnmarshalECDHPrivateKey(secret.Bytes())
	if key == nil {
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
	config, configErr := startupConfig()
	if configErr != nil {
		log.Fatal(configErr)
	}
	if len(os.Args) == 2 && os.Args[1] == "gateway" {
		if !config.SimulatorEnabled {
			log.Fatal("gateway requires SIMULATOR")
		}
		runSimulatorGateway(port)
		return
	}
	if len(os.Args) == 2 && os.Args[1] == "fleet" {
		if !config.SimulatorEnabled {
			log.Fatal("Fleet simulator requires SIMULATOR")
		}
		runFakeFleet(port, config)
		return
	}
	if len(os.Args) == 2 && os.Args[1] == "version" {
		fmt.Println(config.ExpectedProxyBuild, config.ExpectedSDKCommit)
		return
	}
	if len(os.Args) > 2 || len(os.Args) == 2 && (os.Args[1] != "reference" && os.Args[1] != "python") {
		log.Fatal("unknown command or incompatible Tesla environment")
	}
	secretName, keyName, fingerprintName := "TESLA_WAYPOINTS_PROXY_AUTH_SECRET", "TESLA_VCP_KEY_FILE", "TESLA_VCP_PUBLIC_KEY_SHA256"
	if config.SimulatorEnabled {
		secretName, keyName, fingerprintName = "TESLA_SIMULATOR_PROXY_SECRET", "TESLA_SIMULATOR_KEY_FILE", "TESLA_SIMULATOR_KEY_SHA256"
	}
	secret, err := base64.RawURLEncoding.DecodeString(os.Getenv(secretName))
	if err != nil || len(secret) != 32 {
		log.Fatal("configure the 32-byte proxy authentication secret")
	}
	fingerprint := os.Getenv(fingerprintName)
	if fingerprint == "" {
		fingerprint = config.ExpectedPublicKeyFingerprint
	}
	var key protocol.ECDHPrivateKey
	var status string
	if config.SimulatorEnabled {
		key, status = loadProfileKey(os.Getenv(keyName), fingerprint, true)
	} else {
		key, status = loadKey(os.Getenv(keyName), fingerprint)
	}
	confirmedFingerprint := ""
	if status == "READY" {
		confirmedFingerprint = strings.ToLower(fingerprint)
	}
	s := &service{config: config, fingerprint: confirmedFingerprint, key: secret, instance: base64.RawURLEncoding.EncodeToString(randBytes()), keyStatus: status, nonces: make(map[string]time.Time), slots: make(chan struct{}, 2)}
	if key != nil {
		s.send = newVCPSender(key, config)
		if len(os.Args) == 2 {
			switch os.Args[1] {
			case "reference":
				s.config.ExpectedProxyBuild = config.ExpectedReferenceBuild
				s.send = newReferenceSender(key, config)
			case "python":
				s.config.ExpectedProxyBuild = config.ExpectedPythonBuild
				s.config.ExpectedSDKCommit = config.ExpectedPythonSdkVersion
				s.python = make(map[string]sender)
				for version, identity := range config.PythonSDKVersions {
					variant := config
					variant.ExpectedPythonSdkVersion = identity
					s.python[version] = newPythonSender(variant, os.Getenv(keyName), version)
				}
				s.send = s.python["1.25.0"]
			}
		}
	}
	server := &http.Server{Addr: simulatorListenAddress(port, config), Handler: s, ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 8 * time.Second,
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
