package server

import (
	"context"
	"crypto/subtle"
	"fmt"
	"io"
	"net/http"
	"net/http/httputil"
	"net/url"
	"strings"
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
			deleteHeaderCaseInsensitive(request.Header, "Referer")
			query := request.URL.Query()
			if query.Has(nativeBootstrapParam) {
				query.Del(nativeBootstrapParam)
				request.URL.RawQuery = query.Encode()
			}

			incomingPath := request.URL.EscapedPath()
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
		Transport: proxyTransport(client),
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

func proxyTransport(client *http.Client) http.RoundTripper {
	if client == nil {
		return http.DefaultTransport
	}

	transport := client.Transport
	if transport == nil {
		transport = http.DefaultTransport
	}
	if client.Timeout <= 0 {
		return transport
	}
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

func (proxy *handler) ServeHTTP(responseWriter http.ResponseWriter, request *http.Request) {
	if request.Method != http.MethodGet && request.Method != http.MethodHead {
		responseWriter.Header().Set("Allow", "GET, HEAD")
		http.Error(responseWriter, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	isAPI := request.URL.Path == "/v1" || strings.HasPrefix(request.URL.Path, "/v1/")
	if isAPI {
		if !hasNativeToken(request, proxy.apiToken) {
			responseWriter.Header().Set("WWW-Authenticate", "Native proxy session")
			http.Error(responseWriter, "native proxy session required", http.StatusUnauthorized)
			return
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
