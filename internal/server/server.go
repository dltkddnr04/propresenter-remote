package server

import (
	"context"
	"crypto/tls"
	"io/fs"
	"crypto/subtle"
	"fmt"
	"io"
	"net/http"
	"net/http/httputil"
	"net/url"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
)

const nativeCookie = "propresenter-native=1; Path=/; SameSite=Lax"
const nativeTokenCookieName = "propresenter-native-token"
const nativeTokenHeader = "X-ProPresenter-Token"
const nativeBootstrapParam = "propresenter-native-token"

var hopByHopHeaders = []string{
	"Connection",
	"Keep-Alive",
	"Proxy-Authenticate",
	"Proxy-Authorization",
	"TE",
	"Trailer",
	"Transfer-Encoding",
	"Upgrade",
}

type handler struct {
	worker       http.Handler
	propresenter http.Handler
	apiToken     string
	fallback     fs.FS
	commandInFlight atomic.Bool
}

// NewHandler creates the local reverse proxy for the Worker UI and
// ProPresenter's /v1 API. Only GET and HEAD requests are accepted.
//
// The URLs are validated when the handler is created. Since the public API
// returns an http.Handler rather than an error, invalid configuration is
// reported as a 500 response from the returned handler.
func NewHandler(workerURL, propresenterURL string, client *http.Client) http.Handler {
	return NewHandlerWithToken(workerURL, propresenterURL, client, "")
}

// NewHandlerWithToken is the native proxy entry point. A non-empty token
// protects every /v1 request, including GET commands, because ProPresenter's
// API uses GET for output-changing operations. The token is bootstrapped by
// the HTML response as an HttpOnly same-origin cookie.
func NewHandlerWithToken(workerURL, propresenterURL string, client *http.Client, apiToken string) http.Handler {
	return NewHandlerWithFallback(workerURL, propresenterURL, client, apiToken, nil)
}

// NewHandlerWithFallback optionally serves a version-isolated bundled UI when the Worker cannot supply a navigation document.
func NewHandlerWithFallback(workerURL, propresenterURL string, client *http.Client, apiToken string, fallback fs.FS) http.Handler {
	workerTarget, err := parseUpstreamURL(workerURL)
	if err != nil {
		return configurationErrorHandler{label: "worker", err: err}
	}

	propresenterTarget, err := parseUpstreamURL(propresenterURL)
	if err != nil {
		return configurationErrorHandler{label: "propresenter", err: err}
	}

	return &handler{
		worker:       newReverseProxy(workerTarget, client, false, apiToken),
		propresenter: newReverseProxy(propresenterTarget, client, true, apiToken),
		apiToken:     apiToken,
		fallback:     fallback,
	}
}

func parseUpstreamURL(raw string) (*url.URL, error) {
	if strings.TrimSpace(raw) == "" {
		return nil, fmt.Errorf("URL is required")
	}
	target, err := url.Parse(raw)
	if err != nil {
		return nil, fmt.Errorf("invalid URL: %w", err)
	}
	if !target.IsAbs() || target.Host == "" {
		return nil, fmt.Errorf("URL must be absolute and include a host")
	}
	if !strings.EqualFold(target.Scheme, "http") && !strings.EqualFold(target.Scheme, "https") {
		return nil, fmt.Errorf("URL scheme must be http or https")
	}
	target.Scheme = strings.ToLower(target.Scheme)
	if target.Fragment != "" {
		return nil, fmt.Errorf("URL must not contain a fragment")
	}
	return target, nil
}

func newReverseProxy(target *url.URL, client *http.Client, isProPresenter bool, apiToken string) http.Handler {
	proxy := &httputil.ReverseProxy{
		Director: func(request *http.Request) {
			removeHopByHopHeaders(request.Header)
			// The native bootstrap token is only for this proxy. It must never
			// cross either upstream boundary (Worker assets or ProPresenter).
			// The proxy has already authenticated the request in ServeHTTP.
			removeCookie(request.Header, nativeTokenCookieName)
			deleteHeaderCaseInsensitive(request.Header, nativeTokenHeader)
			deleteHeaderCaseInsensitive(request.Header, "X-ProPresenter-Command")
			deleteHeaderCaseInsensitive(request.Header, "Referer")
			query := request.URL.Query()
			if query.Has(nativeBootstrapParam) {
				query.Del(nativeBootstrapParam)
				request.URL.RawQuery = query.Encode()
			}

			incomingPath := request.URL.EscapedPath()
			if _, command := apiRoute(incomingPath); isProPresenter && command {
				*request = *request.WithContext(context.WithValue(request.Context(), commandTransportKey{}, true))
			}
			if incomingPath == "" {
				incomingPath = "/"
			}
			basePath := strings.TrimRight(target.EscapedPath(), "/")
			joinedPath := basePath + incomingPath
			if joinedPath == "" {
				joinedPath = "/"
			}

			decodedPath, err := url.PathUnescape(joinedPath)
			if err != nil {
				// Requests accepted by net/http have a valid escaped path. Keep a
				// safe fallback for manually constructed requests in tests.
				decodedPath = request.URL.Path
			}

			upstreamURL := *target
			upstreamURL.Path = decodedPath
			upstreamURL.RawPath = joinedPath
			upstreamURL.RawQuery = joinRawQuery(target.RawQuery, request.URL.RawQuery)
			upstreamURL.Fragment = ""
			request.URL = &upstreamURL
			request.Host = target.Host
		},
		Transport: proxyTransport(client, isProPresenter),
		ErrorHandler: func(responseWriter http.ResponseWriter, _ *http.Request, err error) {
			label := "worker"
			if isProPresenter {
				label = "propresenter"
			}
			// Do not reflect transport details from a LAN or Worker upstream to
			// clients. The native UI only needs the stable failure class; detailed
			// diagnostics stay in the proxy process log/trace context.
			_ = err
			http.Error(responseWriter, fmt.Sprintf("%s upstream unavailable", label), http.StatusBadGateway)
		},
		ModifyResponse: func(response *http.Response) error {
			removeHopByHopHeaders(response.Header)
			response.Header.Set("X-Content-Type-Options", "nosniff")
			response.Header.Set("Referrer-Policy", "no-referrer")
			if isProPresenter && apiToken != "" { response.Header.Set("Cache-Control", "no-store") }
			if !isProPresenter && isHTMLResponse(response) {
				response.Header.Add("Set-Cookie", nativeCookie)
				if apiToken != "" {
					response.Header.Add("Set-Cookie", nativeTokenCookie(apiToken))
					// The token is generated per proxy process. Do not let a cached
					// bootstrap response outlive that process and strand the browser
					// with an expired session cookie.
					response.Header.Set("Cache-Control", "no-store")
				}
			}
			return nil
		},
	}
	return proxy
}

// Mutating GETs are not idempotent. A dedicated transport that never reuses a
// connection prevents net/http's retry of GETs after a reused connection fails.
// Disable HTTP/2 as well: stream-level retry semantics are not a command contract.
type commandTransportKey struct{}
type splitTransport struct {
	read, command http.RoundTripper
}
func (t splitTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	if mutation, _ := r.Context().Value(commandTransportKey{}).(bool); mutation { return t.command.RoundTrip(r) }
	return t.read.RoundTrip(r)
}

func proxyTransport(client *http.Client, isProPresenter bool) http.RoundTripper {
	var transport http.RoundTripper = http.DefaultTransport
	if client != nil && client.Transport != nil { transport = client.Transport }
	if isProPresenter {
		if standard, ok := transport.(*http.Transport); ok {
			command := standard.Clone()
			command.DisableKeepAlives = true
			command.ForceAttemptHTTP2 = false
			command.TLSNextProto = map[string]func(string, *tls.Conn) http.RoundTripper{}
			transport = splitTransport{read: standard, command: command}
		}
	}
	if client == nil || client.Timeout <= 0 { return transport }
	return timeoutTransport{base: transport, timeout: client.Timeout}
}

type timeoutTransport struct {
	base    http.RoundTripper
	timeout time.Duration
}

func (transport timeoutTransport) RoundTrip(request *http.Request) (*http.Response, error) {
	contextWithTimeout, cancel := context.WithTimeout(request.Context(), transport.timeout)
	response, err := transport.base.RoundTrip(request.WithContext(contextWithTimeout))
	if err != nil {
		cancel()
		return nil, err
	}
	response.Body = &cancelReadCloser{ReadCloser: response.Body, cancel: cancel}
	return response, nil
}

type cancelReadCloser struct {
	io.ReadCloser
	cancel context.CancelFunc
}

func (body *cancelReadCloser) Close() error {
	err := body.ReadCloser.Close()
	body.cancel()
	return err
}

func joinRawQuery(base, incoming string) string {
	switch {
	case base == "":
		return incoming
	case incoming == "":
		return base
	default:
		return base + "&" + incoming
	}
}

func isHTMLResponse(response *http.Response) bool {
	contentType := response.Header.Get("Content-Type")
	mediaType := strings.TrimSpace(strings.SplitN(contentType, ";", 2)[0])
	return strings.EqualFold(mediaType, "text/html")
}

func removeHopByHopHeaders(header http.Header) {
	for key, values := range header {
		if strings.EqualFold(key, "Connection") {
			for _, connection := range values {
				for _, name := range strings.Split(connection, ",") {
					deleteHeaderCaseInsensitive(header, strings.TrimSpace(name))
				}
			}
		}
	}
	for _, name := range hopByHopHeaders {
		deleteHeaderCaseInsensitive(header, name)
	}
}

func deleteHeaderCaseInsensitive(header http.Header, name string) {
	for key := range header {
		if strings.EqualFold(key, name) {
			delete(header, key)
		}
	}
}

func removeCookie(header http.Header, name string) {
	values := header.Values("Cookie")
	if len(values) == 0 {
		return
	}
	kept := make([]string, 0, len(values))
	for _, value := range values {
		parts := strings.Split(value, ";")
		remaining := make([]string, 0, len(parts))
		for _, part := range parts {
			trimmed := strings.TrimSpace(part)
			if trimmed == "" || strings.HasPrefix(trimmed, name+"=") {
				continue
			}
			remaining = append(remaining, trimmed)
		}
		if len(remaining) > 0 {
			kept = append(kept, strings.Join(remaining, "; "))
		}
	}
	if len(kept) == 0 {
		header.Del("Cookie")
	} else {
		header.Set("Cookie", strings.Join(kept, "; "))
	}
}

func nativeTokenCookie(token string) string {
	return nativeTokenCookieName + "=" + token + "; Path=/; HttpOnly; SameSite=Strict"
}

func hasNativeToken(request *http.Request, expected string) bool {
	if expected == "" {
		return true
	}
	if cookie, err := request.Cookie(nativeTokenCookieName); err == nil && secureTokenEqual(cookie.Value, expected) {
		return true
	}
	return secureTokenEqual(request.Header.Get(nativeTokenHeader), expected)
}

func secureTokenEqual(actual, expected string) bool {
	if len(actual) != len(expected) {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(actual), []byte(expected)) == 1
}

// apiRoute classifies the exact read and output-changing endpoints used by the app.
// Decode one segment at a time and never allow embedded separators or traversal.
func apiRoute(rawPath string) (allowed, command bool) {
	parts := strings.Split(strings.TrimPrefix(rawPath, "/"), "/")
	for i, part := range parts {
		decoded, err := url.PathUnescape(part)
		if err != nil || decoded == "" || decoded == "." || decoded == ".." || strings.ContainsAny(decoded, "/\\%\x00") {
			return false, false
		}
		for _, ch := range decoded { if ch < 32 || ch == 127 { return false, false } }
		parts[i] = decoded
	}
	if len(parts) < 2 || parts[0] != "v1" { return false, false }
	index := func(s string) bool { n, err := strconv.Atoi(s); return err == nil && n >= 0 && strconv.Itoa(n) == s }
	switch len(parts) {
	case 2:
		return parts[1] == "playlists" || parts[1] == "libraries", false
	case 3:
		switch parts[1] {
		case "presentation", "playlist", "library": return true, false
		case "status": return parts[2] == "slide" || parts[2] == "layers", false
		case "trigger":
			ok := parts[2] == "next" || parts[2] == "previous"
			return ok, ok
		}
	case 5:
		if parts[1] == "presentation" && parts[3] == "thumbnail" && index(parts[4]) { return true, false }
		if (parts[1] == "playlist" || parts[1] == "presentation" && parts[2] == "active") && index(parts[3]) && parts[4] == "trigger" { return true, true }
	case 6:
		if parts[1] == "presentation" && parts[2] == "active" && parts[3] == "group" && index(parts[4]) && parts[5] == "trigger" { return true, true }
		if parts[1] == "library" && index(parts[4]) && parts[5] == "trigger" { return true, true }
		if parts[1] == "playlist" && index(parts[3]) && parts[4] == "thumbnail" && index(parts[5]) { return true, false }
	case 7:
		if parts[1] == "playlist" && parts[2] == "active" && parts[3] == "presentation" && index(parts[4]) && parts[5] == "thumbnail" && index(parts[6]) { return true, false }
	}
	return false, false
}

func commandIntent(request *http.Request, token string) bool {
	site := request.Header.Get("Sec-Fetch-Site")
	if site != "" && site != "same-origin" && site != "none" { return false }
	if origin := request.Header.Get("Origin"); origin != "" {
		scheme := "http"
		if request.TLS != nil { scheme = "https" }
		if origin != scheme + "://" + request.Host { return false }
	}
	if secureTokenEqual(request.Header.Get(nativeTokenHeader), token) || request.Header.Get("X-ProPresenter-Command") == "1" { return true }
	mode := request.Header.Get("Sec-Fetch-Mode")
	return site == "same-origin" && (mode == "cors" || mode == "same-origin")
}

func (proxy *handler) ServeHTTP(responseWriter http.ResponseWriter, request *http.Request) {
	if request.Method != http.MethodGet && request.Method != http.MethodHead {
		responseWriter.Header().Set("Allow", "GET, HEAD")
		http.Error(responseWriter, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if _, err := url.ParseQuery(request.URL.RawQuery); err != nil { http.Error(responseWriter, "invalid query", http.StatusBadRequest); return }
	isAPI := request.URL.Path == "/v1" || strings.HasPrefix(request.URL.Path, "/v1/")
	if isAPI {
		if !hasNativeToken(request, proxy.apiToken) {
			responseWriter.Header().Set("WWW-Authenticate", "Native proxy session")
			http.Error(responseWriter, "native proxy session required", http.StatusUnauthorized)
			return
		}
		if proxy.apiToken != "" {
			allowed, command := apiRoute(request.URL.EscapedPath())
			if !allowed { http.Error(responseWriter, "API route unavailable", http.StatusNotFound); return }
			if command {
				if request.Method != http.MethodGet { http.Error(responseWriter, "method not allowed", http.StatusMethodNotAllowed); return }
				if !commandIntent(request, proxy.apiToken) { http.Error(responseWriter, "command intent required", http.StatusForbidden); return }
			// Do not queue another device's mutation behind an in-flight request:
			// its target may no longer match by the time the request is dispatched.
			// Reads remain available for monitoring and reconciliation.
			if !proxy.commandInFlight.CompareAndSwap(false, true) {
				responseWriter.Header().Set("Cache-Control", "no-store")
				http.Error(responseWriter, "another command is in progress; inspect output and retry deliberately", http.StatusConflict)
				return
			}
			defer proxy.commandInFlight.Store(false)
			}
		}
	} else if proxy.apiToken != "" && (!hasNativeToken(request, proxy.apiToken) || request.URL.Query().Has(nativeBootstrapParam)) {
		// Do not make the token discoverable by simply fetching the Worker HTML
		// from another LAN device. The native app/QR URL carries the one-time
		// bootstrap value; after the redirect the browser uses the HttpOnly cookie.
		if !hasNativeToken(request, proxy.apiToken) && !secureTokenEqual(request.URL.Query().Get(nativeBootstrapParam), proxy.apiToken) {
			responseWriter.Header().Set("WWW-Authenticate", "Native proxy session")
			http.Error(responseWriter, "native proxy session required", http.StatusUnauthorized)
			return
		}
		query := request.URL.Query()
		query.Del(nativeBootstrapParam)
		request.URL.RawQuery = query.Encode()
		responseWriter.Header().Add("Set-Cookie", nativeCookie)
		responseWriter.Header().Add("Set-Cookie", nativeTokenCookie(proxy.apiToken))
		responseWriter.Header().Set("Cache-Control", "no-store")
		responseWriter.Header().Set("Referrer-Policy", "no-referrer")
		http.Redirect(responseWriter, request, request.URL.RequestURI(), http.StatusFound)
		return
	}

	// Authentication applies to both bundled assets and navigation, just as
	// it does to Worker assets. Never fall back on a ProPresenter API error.
	if !isAPI && proxy.fallback != nil {
		if strings.HasPrefix(request.URL.Path, offlinePrefix) {
			proxy.serveOfflineAsset(responseWriter, request)
			return
		}
		if isNavigation(request.URL.Path) {
			if request.URL.Query().Get("offline") == "1" {
				proxy.serveOfflineIndex(responseWriter, request)
				return
			}
			// Suppress an upstream error response before committing its headers.
			// Successful Worker HTML remains the primary, automatically updated UI.
			writer := &navigationWriter{header: make(http.Header)}
			ctx, cancel := context.WithTimeout(request.Context(), 5*time.Second)
			defer cancel()
			navigation := request.Clone(ctx)
			for _, name := range []string{"If-None-Match", "If-Modified-Since", "Range", "If-Range"} { navigation.Header.Del(name) }
			captureNavigation(proxy.worker, navigation, writer)
			if ctx.Err() != nil || !writer.complete(request.Method) {
				proxy.serveOfflineIndex(responseWriter, request)
			} else { writer.deliver(responseWriter, request.Method) }
			return
		}
	}
	var upstream http.Handler
	if isAPI {
		upstream = proxy.propresenter
	} else {
		upstream = proxy.worker
	}
	if request.Method == http.MethodHead {
		upstream.ServeHTTP(headResponseWriter{ResponseWriter: responseWriter}, request)
		return
	}
	upstream.ServeHTTP(responseWriter, request)
}

type headResponseWriter struct {
	http.ResponseWriter
}

func (writer headResponseWriter) Write(body []byte) (int, error) {
	return len(body), nil
}

type configurationErrorHandler struct {
	label string
	err   error
}

func (handler configurationErrorHandler) ServeHTTP(responseWriter http.ResponseWriter, _ *http.Request) {
	http.Error(responseWriter, fmt.Sprintf("invalid %s upstream configuration: %v", handler.label, handler.err), http.StatusInternalServerError)
}
