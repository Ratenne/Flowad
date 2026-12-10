package main

import (
	"crypto/subtle"
	"io"
	"log"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"strings"
	"time"
)

func simulatorListenAddress(port string, config configuration) string {
	if config.SimulatorEnabled && os.Getenv("TESLA_SIMULATOR_LOOPBACK") == "true" {
		return "127.0.0.1:" + port
	}
	return ":" + port
}

func runSimulatorGateway(port string) {
	secret := os.Getenv("TESLA_SIMULATOR_GATEWAY_SECRET")
	if !opaque.MatchString(secret) {
		log.Fatal("configure the simulator gateway secret")
	}
	origins := map[string]string{
		"fleet":      "http://127.0.0.1:8090",
		"custom":     "http://127.0.0.1:8091",
		"reference":  "http://127.0.0.1:8092",
		"maps2tesla": "http://127.0.0.1:8093",
	}
	transport := &http.Transport{MaxIdleConnsPerHost: 4, IdleConnTimeout: 20 * time.Second, ResponseHeaderTimeout: 29 * time.Second}
	routes := make(map[string]*httputil.ReverseProxy, len(origins))
	for name, value := range origins {
		upstream, _ := url.Parse(value)
		routes[name] = &httputil.ReverseProxy{
			Rewrite:   func(r *httputil.ProxyRequest) { r.SetURL(upstream); r.Out.Header.Del("X-Flowad-Simulator-Gateway") },
			Transport: transport, ErrorLog: log.New(io.Discard, "", 0),
		}
	}
	ready := &http.Client{Timeout: 400 * time.Millisecond, Transport: transport,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	server := http.Server{Addr: ":" + port, ReadHeaderTimeout: 4 * time.Second, ReadTimeout: 8 * time.Second,
		WriteTimeout: 32 * time.Second, IdleTimeout: 20 * time.Second, MaxHeaderBytes: 16 << 10}
	server.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		if r.Method == http.MethodGet && r.URL.Path == "/readyz" {
			for _, origin := range origins {
				resp, err := ready.Get(origin + "/readyz")
				if err != nil {
					w.WriteHeader(http.StatusServiceUnavailable)
					return
				}
				resp.Body.Close()
				if resp.StatusCode != 200 {
					w.WriteHeader(http.StatusServiceUnavailable)
					return
				}
			}
			w.WriteHeader(http.StatusOK)
			return
		}
		if subtle.ConstantTimeCompare([]byte(r.Header.Get("X-Flowad-Simulator-Gateway")), []byte(secret)) != 1 {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		section, _, found := strings.Cut(strings.TrimPrefix(r.URL.Path, "/"), "/")
		proxy := routes[section]
		if !found || proxy == nil || r.URL.RawQuery != "" || r.URL.EscapedPath() != r.URL.Path {
			http.NotFound(w, r)
			return
		}
		r.Body = http.MaxBytesReader(w, r.Body, 16384)
		http.StripPrefix("/"+section, proxy).ServeHTTP(w, r)
	})
	log.Fatal(server.ListenAndServe())
}
