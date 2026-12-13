package server

import (
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"sync/atomic"
	"time"
	"testing/fstest"
)

type roundTripFunc func(*http.Request) (*http.Response, error)

func (roundTrip roundTripFunc) RoundTrip(request *http.Request) (*http.Response, error) {
	return roundTrip(request)
}

func TestNewHandlerRoutesAPIAndWorkerPaths(t *testing.T) {
	var requests []*http.Request
	transport := roundTripFunc(func(request *http.Request) (*http.Response, error) {
		requests = append(requests, request)
		body := "worker"
		contentType := "text/html; charset=utf-8"
		header := http.Header{"Cache-Control": {"public, max-age=60"}, "Content-Type": {contentType}}
		if request.URL.Host == "127.0.0.1:1025" {
			body = "propresenter"
			contentType = "application/json"
			header = http.Header{"Cache-Control": {"public, max-age=60"}, "Content-Type": {contentType}}
		} else {
			header["Connection"] = []string{"X-Worker-Hop"}
			header["X-Worker-Hop"] = []string{"should-not-copy"}
		}
		return response(request, http.StatusAccepted, header, body), nil
	})
	handler := NewHandler("http://127.0.0.1:8788/", "http://127.0.0.1:1025", &http.Client{Transport: transport})

	workerRequest := httptest.NewRequest(http.MethodGet, "http://proxy.local/remote?view=live", nil)
	workerRecorder := httptest.NewRecorder()
	handler.ServeHTTP(workerRecorder, workerRequest)
	if workerRecorder.Code != http.StatusAccepted {
		t.Fatalf("worker status = %d, want %d", workerRecorder.Code, http.StatusAccepted)
	}
	if workerRecorder.Header().Get("Content-Type") != "text/html; charset=utf-8" {
		t.Fatalf("worker content type = %q", workerRecorder.Header().Get("Content-Type"))
	}
	if workerRecorder.Header().Get("Cache-Control") != "public, max-age=60" {
		t.Fatalf("cache control = %q", workerRecorder.Header().Get("Cache-Control"))
	}
	if workerRecorder.Body.String() != "worker" {
		t.Fatalf("worker body = %q", workerRecorder.Body.String())
	}
	if workerRecorder.Header().Get("Connection") != "" || workerRecorder.Header().Get("X-Worker-Hop") != "" {
		t.Fatalf("hop-by-hop headers were copied: %#v", workerRecorder.Header())
	}

	apiRequest := httptest.NewRequest(http.MethodHead, "http://proxy.local/v1/presentation/active?chunked=false", nil)
	apiRecorder := httptest.NewRecorder()
	handler.ServeHTTP(apiRecorder, apiRequest)
	if apiRecorder.Code != http.StatusAccepted {
		t.Fatalf("API status = %d, want %d", apiRecorder.Code, http.StatusAccepted)
	}
	if apiRecorder.Body.Len() != 0 {
		t.Fatalf("HEAD response body length = %d, want 0", apiRecorder.Body.Len())
	}

	if len(requests) != 2 {
		t.Fatalf("upstream request count = %d, want 2", len(requests))
	}
	if requests[0].URL.String() != "http://127.0.0.1:8788/remote?view=live" {
		t.Fatalf("worker upstream URL = %q", requests[0].URL.String())
	}
	if requests[0].Method != http.MethodGet || requests[0].Host != "127.0.0.1:8788" {
		t.Fatalf("worker method/host = %s/%q", requests[0].Method, requests[0].Host)
	}
	if requests[1].URL.String() != "http://127.0.0.1:1025/v1/presentation/active?chunked=false" {
		t.Fatalf("API upstream URL = %q", requests[1].URL.String())
	}
	if requests[1].Method != http.MethodHead || requests[1].Host != "127.0.0.1:1025" {
		t.Fatalf("API method/host = %s/%q", requests[1].Method, requests[1].Host)
	}
}

func TestNewHandlerPreservesWorkerPathTraversalAndConfiguredPrefix(t *testing.T) {
	var gotURL *url.URL
	transport := roundTripFunc(func(request *http.Request) (*http.Response, error) {
		copy := *request.URL
		gotURL = &copy
		return response(request, http.StatusOK, http.Header{"Content-Type": {"text/plain"}}, "ok"), nil
	})
	handler := NewHandler("http://127.0.0.1:8788/static/", "http://127.0.0.1:1025", &http.Client{Transport: transport})

	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "http://proxy.local/../remote/%2Fslide?x=1", nil))
	if recorder.Code != http.StatusOK {
		t.Fatalf("status = %d, want %d", recorder.Code, http.StatusOK)
	}
	if gotURL == nil {
		t.Fatal("upstream request was not captured")
	}
	if gotURL.Host != "127.0.0.1:8788" {
		t.Fatalf("upstream host = %q", gotURL.Host)
	}
	if gotURL.EscapedPath() != "/static/../remote/%2Fslide" {
		t.Fatalf("upstream escaped path = %q", gotURL.EscapedPath())
	}
	if gotURL.RawQuery != "x=1" {
		t.Fatalf("upstream query = %q", gotURL.RawQuery)
	}
}

func TestNewHandlerAddsNativeCookieOnlyToHTMLWithoutCookie(t *testing.T) {
	transport := roundTripFunc(func(request *http.Request) (*http.Response, error) {
		if request.URL.Path == "/with-cookie" {
			return response(request, http.StatusOK, http.Header{
				"Content-Type": {"text/html"},
				"Set-Cookie":   {"existing=1; Path=/"},
			}, "existing"), nil
		}
		if request.URL.Path == "/text" {
			return response(request, http.StatusOK, http.Header{"Content-Type": {"text/plain"}}, "text"), nil
		}
		return response(request, http.StatusOK, http.Header{"Content-Type": {"text/html; charset=utf-8"}}, "html"), nil
	})
	handler := NewHandler("http://127.0.0.1:8788", "http://127.0.0.1:1025", &http.Client{Transport: transport})

	withoutCookie := httptest.NewRecorder()
	handler.ServeHTTP(withoutCookie, httptest.NewRequest(http.MethodGet, "http://proxy.local/", nil))
	if got := withoutCookie.Header().Values("Set-Cookie"); len(got) != 1 || got[0] != nativeCookie {
		t.Fatalf("native cookie = %#v", got)
	}

	withCookie := httptest.NewRecorder()
	handler.ServeHTTP(withCookie, httptest.NewRequest(http.MethodGet, "http://proxy.local/with-cookie", nil))
	if got := withCookie.Header().Values("Set-Cookie"); len(got) != 2 || got[0] != "existing=1; Path=/" || got[1] != nativeCookie {
		t.Fatalf("existing cookie = %#v", got)
	}

	text := httptest.NewRecorder()
	handler.ServeHTTP(text, httptest.NewRequest(http.MethodGet, "http://proxy.local/text", nil))
	if got := text.Header().Values("Set-Cookie"); len(got) != 0 {
		t.Fatalf("text response cookies = %#v", got)
	}
}

func TestNewHandlerRejectsDisallowedMethods(t *testing.T) {
	called := false
	transport := roundTripFunc(func(request *http.Request) (*http.Response, error) {
		called = true
		return response(request, http.StatusOK, nil, "unexpected"), nil
	})
	handler := NewHandler("http://127.0.0.1:8788", "http://127.0.0.1:1025", &http.Client{Transport: transport})

	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, httptest.NewRequest(http.MethodPost, "http://proxy.local/v1/trigger/next", strings.NewReader("body")))
	if recorder.Code != http.StatusMethodNotAllowed {
		t.Fatalf("status = %d, want %d", recorder.Code, http.StatusMethodNotAllowed)
	}
	if recorder.Header().Get("Allow") != "GET, HEAD" {
		t.Fatalf("Allow = %q", recorder.Header().Get("Allow"))
	}
	if called {
		t.Fatal("disallowed request reached upstream")
	}
}

func TestNewHandlerWithTokenProtectsAPIAndDoesNotForwardToken(t *testing.T) {
	var forwardedCookie string
	transport := roundTripFunc(func(request *http.Request) (*http.Response, error) {
		forwardedCookie = request.Header.Get("Cookie")
		if request.URL.Path == "/" {
			return response(request, http.StatusOK, http.Header{"Content-Type": {"text/html"}}, "<html></html>"), nil
		}
		return response(request, http.StatusNoContent, nil, ""), nil
	})
	handler := NewHandlerWithToken("http://worker.local", "http://127.0.0.1:1025", &http.Client{Transport: transport}, "random-session-token")

	unauthorized := httptest.NewRecorder()
	handler.ServeHTTP(unauthorized, httptest.NewRequest(http.MethodGet, "http://proxy.local/v1/trigger/next", nil))
	if unauthorized.Code != http.StatusUnauthorized {
		t.Fatalf("unauthorized status = %d, want %d", unauthorized.Code, http.StatusUnauthorized)
	}
	wrongToken := httptest.NewRecorder()
	wrongRequest := httptest.NewRequest(http.MethodGet, "http://proxy.local/v1/trigger/next", nil)
	wrongRequest.AddCookie(&http.Cookie{Name: nativeTokenCookieName, Value: "wrong-token"})
	handler.ServeHTTP(wrongToken, wrongRequest)
	if wrongToken.Code != http.StatusUnauthorized {
		t.Fatalf("wrong-token status = %d, want %d", wrongToken.Code, http.StatusUnauthorized)
	}

	bootstrap := httptest.NewRecorder()
	withoutBootstrap := httptest.NewRecorder()
	handler.ServeHTTP(withoutBootstrap, httptest.NewRequest(http.MethodGet, "http://proxy.local/", nil))
	if withoutBootstrap.Code != http.StatusUnauthorized {
		t.Fatalf("unpaired bootstrap status = %d, want %d", withoutBootstrap.Code, http.StatusUnauthorized)
	}
	handler.ServeHTTP(bootstrap, httptest.NewRequest(http.MethodGet, "http://proxy.local/?propresenter-native-token=random-session-token", nil))
	if bootstrap.Code != http.StatusFound {
		t.Fatalf("bootstrap status = %d, want %d", bootstrap.Code, http.StatusFound)
	}
	if bootstrap.Header().Get("Location") != "/" {
		t.Fatalf("bootstrap location = %q, want clean root", bootstrap.Header().Get("Location"))
	}
	if len(bootstrap.Header().Values("Set-Cookie")) != 2 {
		t.Fatalf("bootstrap cookies = %#v, want native marker and token", bootstrap.Header().Values("Set-Cookie"))
	}
	cleanPage := httptest.NewRecorder()
	cleanRequest := httptest.NewRequest(http.MethodGet, "http://proxy.local/", nil)
	cleanRequest.AddCookie(&http.Cookie{Name: nativeTokenCookieName, Value: "random-session-token"})
	handler.ServeHTTP(cleanPage, cleanRequest)
	if cleanPage.Code != http.StatusOK || cleanPage.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("authorized clean page = %d, cache-control %q", cleanPage.Code, cleanPage.Header().Get("Cache-Control"))
	}

	authorized := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodGet, "http://proxy.local/v1/trigger/next", nil)
	request.AddCookie(&http.Cookie{Name: nativeTokenCookieName, Value: "random-session-token"})
	request.Header.Set("X-ProPresenter-Command", "1")
	handler.ServeHTTP(authorized, request)
	if authorized.Code != http.StatusNoContent {
		t.Fatalf("authorized status = %d, want %d", authorized.Code, http.StatusNoContent)
	}
	if strings.Contains(forwardedCookie, nativeTokenCookieName) {
		t.Fatalf("native token was forwarded upstream: %q", forwardedCookie)
	}
}

func TestNativeAPIRejectsUnsafeRoutesAndCommandMethods(t *testing.T) {
	calls := 0
	transport := roundTripFunc(func(request *http.Request) (*http.Response, error) {
		calls++
		if request.Header.Get("X-ProPresenter-Command") != "" { t.Fatal("intent forwarded upstream") }
		return response(request, http.StatusNoContent, nil, ""), nil
	})
	handler := NewHandlerWithToken("http://worker.local", "http://propresenter.local", &http.Client{Transport: transport}, "test-token")
	cases := []struct{ method, path, site, intent string; status int }{
		{"HEAD", "/v1/trigger/next", "same-origin", "1", 405},
		{"GET", "/v1/trigger/next", "cross-site", "1", 403},
		{"GET", "/v1/trigger/next", "", "", 403},
		{"GET", "/v1/clear/all", "same-origin", "1", 404},
		{"GET", "/v1/playlist/../0/trigger", "same-origin", "1", 404},
		{"GET", "/v1/trigger/next", "same-origin", "1", 204},
		{"GET", "/v1/presentation/active", "", "", 204},
	}
	for _, tc := range cases {
		req := httptest.NewRequest(tc.method, "http://proxy.local"+tc.path, nil)
		req.AddCookie(&http.Cookie{Name: nativeTokenCookieName, Value: "test-token"})
		req.Header.Set("Sec-Fetch-Site", tc.site)
		req.Header.Set("X-ProPresenter-Command", tc.intent)
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		if rec.Code != tc.status { t.Fatalf("%s %s: %d want %d", tc.method, tc.path, rec.Code, tc.status) }
	}
	if calls != 2 { t.Fatalf("unexpected forwarded calls: %d", calls) }
}

func TestAuthenticatedBootstrapStripsQueryAndReferrer(t *testing.T) {
	calls := 0
	transport := roundTripFunc(func(request *http.Request) (*http.Response, error) {
		calls++
		if request.URL.Query().Has(nativeBootstrapParam) || request.Header.Get("Referer") != "" {
			t.Fatal("bootstrap credential reached upstream")
		}
		return response(request, http.StatusNoContent, nil, ""), nil
	})
	handler := NewHandlerWithToken("http://worker.local", "http://propresenter.local", &http.Client{Transport: transport}, "test-token")
	for _, path := range []string{"/?propresenter-native-token=test-token&keep=1", "/v1/status/slide?propresenter-native-token=test-token&keep=1"} {
		req := httptest.NewRequest(http.MethodGet, "http://proxy.local"+path, nil)
		req.AddCookie(&http.Cookie{Name: nativeTokenCookieName, Value: "test-token"})
		req.Header.Set("Referer", "http://proxy.local/?propresenter-native-token=test-token")
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		if path[1] == '?' {
			if rec.Code != http.StatusFound || rec.Header().Get("Location") != "/?keep=1" || rec.Header().Get("Referrer-Policy") != "no-referrer" || rec.Header().Get("Cache-Control") != "no-store" {
				t.Fatalf("unexpected bootstrap response: %d %v", rec.Code, rec.Header())
			}
		} else if rec.Code != http.StatusNoContent {
			t.Fatalf("unexpected API response: %d", rec.Code)
		}
	}
	if calls != 1 { t.Fatalf("upstream calls = %d, want 1", calls) }
}

func TestNewHandlerWithTokenNeverForwardsSecretToEitherUpstream(t *testing.T) {
	workerCookies := make(chan string, 1)
	propresenterCookies := make(chan string, 1)
	workerHeaders := make(chan string, 1)
	propresenterHeaders := make(chan string, 1)
	transport := roundTripFunc(func(request *http.Request) (*http.Response, error) {
		if request.URL.Host == "worker.local" {
			workerCookies <- request.Header.Get("Cookie")
			workerHeaders <- request.Header.Get(nativeTokenHeader)
			return response(request, http.StatusOK, http.Header{"Content-Type": {"text/html"}}, "<html></html>"), nil
		}
		propresenterCookies <- request.Header.Get("Cookie")
		propresenterHeaders <- request.Header.Get(nativeTokenHeader)
		return response(request, http.StatusNoContent, nil, ""), nil
	})
	handler := NewHandlerWithToken("http://worker.local", "http://propresenter.local", &http.Client{Transport: transport}, "random-session-token")

	workerRequest := httptest.NewRequest(http.MethodGet, "http://proxy.local/", nil)
	workerRequest.AddCookie(&http.Cookie{Name: nativeTokenCookieName, Value: "random-session-token"})
	workerRequest.Header.Set(nativeTokenHeader, "random-session-token")
	workerRecorder := httptest.NewRecorder()
	handler.ServeHTTP(workerRecorder, workerRequest)
	if workerRecorder.Code != http.StatusOK {
		t.Fatalf("worker status = %d, want %d", workerRecorder.Code, http.StatusOK)
	}

	apiRequest := httptest.NewRequest(http.MethodGet, "http://proxy.local/v1/trigger/next", nil)
	apiRequest.AddCookie(&http.Cookie{Name: nativeTokenCookieName, Value: "random-session-token"})
	apiRequest.Header.Set(nativeTokenHeader, "random-session-token")
	apiRecorder := httptest.NewRecorder()
	handler.ServeHTTP(apiRecorder, apiRequest)
	if apiRecorder.Code != http.StatusNoContent {
		t.Fatalf("ProPresenter status = %d, want %d", apiRecorder.Code, http.StatusNoContent)
	}

	if got := <-workerCookies; strings.Contains(got, nativeTokenCookieName) || strings.Contains(got, "random-session-token") {
		t.Fatalf("native token reached Worker upstream: %q", got)
	}
	if got := <-propresenterCookies; strings.Contains(got, nativeTokenCookieName) || strings.Contains(got, "random-session-token") {
		t.Fatalf("native token reached ProPresenter upstream: %q", got)
	}
	if got := <-workerHeaders; got != "" {
		t.Fatalf("native token header reached Worker upstream: %q", got)
	}
	if got := <-propresenterHeaders; got != "" {
		t.Fatalf("native token header reached ProPresenter upstream: %q", got)
	}
}

func TestNewHandlerReturnsBadGatewayForUpstreamError(t *testing.T) {
	transport := roundTripFunc(func(*http.Request) (*http.Response, error) {
		return nil, errors.New("connection refused")
	})
	handler := NewHandler("http://127.0.0.1:8788", "http://127.0.0.1:1025", &http.Client{Transport: transport})

	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "http://proxy.local/v1", nil))
	if recorder.Code != http.StatusBadGateway {
		t.Fatalf("status = %d, want %d", recorder.Code, http.StatusBadGateway)
	}
	if !strings.Contains(recorder.Body.String(), "upstream unavailable") {
		t.Fatalf("error body = %q", recorder.Body.String())
	}
}

func TestNewHandlerReportsInvalidConfiguration(t *testing.T) {
	handler := NewHandler("worker-relative", "http://127.0.0.1:1025", http.DefaultClient)
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "http://proxy.local/", nil))
	if recorder.Code != http.StatusInternalServerError {
		t.Fatalf("status = %d, want %d", recorder.Code, http.StatusInternalServerError)
	}
	if !strings.Contains(recorder.Body.String(), "invalid worker upstream configuration") {
		t.Fatalf("error body = %q", recorder.Body.String())
	}
}

func response(request *http.Request, status int, header http.Header, body string) *http.Response {
	if header == nil {
		header = make(http.Header)
	}
	return &http.Response{
		StatusCode:    status,
		Status:        http.StatusText(status),
		Header:        header,
		Body:          io.NopCloser(strings.NewReader(body)),
		ContentLength: int64(len(body)),
		Request:       request,
	}
}

func TestPairedRouteRejectsNestedEncodingAndControls(t *testing.T) {
	for _, path := range []string{"/v1/presentation/a%252fb", "/v1/presentation/%252e%252e", "/v1/presentation/a%0Ab", "/v1/presentation/a%7Fb"} {
		if allowed, _ := apiRoute(path); allowed { t.Errorf("unsafe path allowed: %s", path) }
	}
}

func TestBundledFrontendFallbackIsolatedAndAuthenticated(t *testing.T) {
	offline := fstest.MapFS{
		"index.html": &fstest.MapFile{Data: []byte("<html><script src='/__pp_offline/assets/bundle.js'></script>offline</html>")},
		"assets/bundle.js": &fstest.MapFile{Data: []byte("offline JS")},
	}
	calls := 0
	fail := false
	network := false
	transport := roundTripFunc(func(req *http.Request) (*http.Response, error) {
		calls++
		if req.URL.Host == "propresenter.local" { return response(req, 503, nil, "device error"), nil }
		if network { return nil, errors.New("offline") }
		if fail { return response(req, 503, http.Header{"Content-Type": {"text/plain"}, "X-Worker-Error": {"old"}}, "worker error"), nil }
		return response(req, 200, http.Header{"Content-Type": {"text/html"}}, "online UI"), nil
	})
	h := NewHandlerWithFallback("http://worker.local", "http://propresenter.local", &http.Client{Transport: transport}, "test-token", offline)
	get := func(path string, authenticated bool) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodGet, "http://proxy.local"+path, nil)
		if authenticated { req.AddCookie(&http.Cookie{Name: nativeTokenCookieName, Value: "test-token"}) }
		w := httptest.NewRecorder()
		h.ServeHTTP(w, req)
		return w
	}
	if r := get("/", true); r.Code != 200 || r.Body.String() != "online UI" { t.Fatalf("online response: %d %s", r.Code, r.Body.String()) }
	fail = true
	if r := get("/remote", true); r.Code != 200 || !strings.Contains(r.Body.String(), "offline</html>") || r.Header().Get("X-Worker-Error") != "" || r.Header().Get("X-ProPresenter-Frontend") != "bundled" { t.Fatalf("fallback: %d %v %s", r.Code, r.Header(), r.Body.String()) }
	network = true
	if r := get("/", true); r.Code != 200 || r.Header().Get("X-ProPresenter-Frontend") != "bundled" { t.Fatalf("network fallback: %d", r.Code) }
	before := calls
	if r := get("/__pp_offline/assets/bundle.js", true); r.Code != 200 || r.Body.String() != "offline JS" { t.Fatalf("asset: %d %s", r.Code, r.Body.String()) }
	if r := get("/__pp_offline/assets/bundle.js", false); r.Code != 401 { t.Fatalf("unauthenticated asset: %d", r.Code) }
	if r := get("/__pp_offline/assets/../index.html", true); r.Code != 404 { t.Fatalf("traversal: %d", r.Code) }
	if r := get("/?offline=1", true); r.Code != 200 || r.Header().Get("X-ProPresenter-Frontend") != "bundled" { t.Fatalf("manual fallback: %d", r.Code) }
	if calls != before { t.Fatalf("local resources contacted upstream") }
	fail = false
	network = false
	if r := get("/remote", true); r.Code != 200 || r.Body.String() != "online UI" || r.Header().Get("X-ProPresenter-Frontend") == "bundled" { t.Fatalf("online recovery: %d %s", r.Code, r.Body.String()) }
	if r := get("/v1/status/layers", true); r.Code != 503 || r.Body.String() != "device error" { t.Fatalf("API fallback must never hide device failure: %d %s", r.Code, r.Body.String()) }
}

// Regression: an upstream that has executed a GET but loses its response must
// receive one mutation, not an automatic replay on a new connection.
func TestMutationDoesNotRetryAfterLostResponse(t *testing.T) {
	var mutations atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/status/layers" { w.Write([]byte("{}")); return }
		if r.URL.Path != "/v1/trigger/next" { t.Errorf("unexpected path %s", r.URL.Path); w.WriteHeader(404); return }
		n := mutations.Add(1)
		if n == 1 {
			h, ok := w.(http.Hijacker)
			if !ok { t.Error("missing hijacker"); return }
			conn, _, err := h.Hijack()
			if err != nil { t.Error(err); return }
			conn.Close()
			return
		}
		w.WriteHeader(204)
	}))
	defer upstream.Close()
	transport := http.DefaultTransport.(*http.Transport).Clone()
	defer transport.CloseIdleConnections()
	handler := NewHandlerWithToken(upstream.URL, upstream.URL, &http.Client{Transport: transport, Timeout: time.Second}, "test-token")
	request := func(path string) *httptest.ResponseRecorder {
		r := httptest.NewRequest("GET", "http://local"+path, nil)
		r.Header.Set(nativeTokenHeader, "test-token")
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		return w
	}
	if w := request("/v1/status/layers"); w.Code != 200 { t.Fatalf("warm read = %d", w.Code) }
	if w := request("/v1/trigger/next"); w.Code != 502 { t.Fatalf("lost response = %d want 502", w.Code) }
	if n := mutations.Load(); n != 1 { t.Fatalf("mutation replayed: %d", n) }
	if w := request("/v1/trigger/next"); w.Code != 204 { t.Fatalf("new deliberate command = %d", w.Code) }
	if n := mutations.Load(); n != 2 { t.Fatalf("new command count = %d", n) }
}

func TestNativeRejectsOverlappingMutationsButAllowsReads(t *testing.T) {
	var mutations atomic.Int32
	started := make(chan struct{})
	release := make(chan struct{})
	defer close(release)
	transport := roundTripFunc(func(r *http.Request) (*http.Response, error) {
		if r.URL.Path == "/v1/status/layers" {
			return response(r, 200, nil, "{}"), nil
		}
		if mutations.Add(1) == 1 {
			close(started)
			<-release
		}
		return response(r, 204, nil, ""), nil
	})
	h := NewHandlerWithToken("http://worker.local", "http://device.local", &http.Client{Transport: transport}, "token")
	request := func(path, controller string) *httptest.ResponseRecorder {
		r := httptest.NewRequest("GET", "http://proxy.local"+path, nil)
		r.Header.Set(nativeTokenHeader, "token")
		r.RemoteAddr = controller
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		return w
	}
	done := make(chan *httptest.ResponseRecorder, 1)
	go func() { done <- request("/v1/trigger/next", "192.0.2.1:1000") }()
	select {
	case <-started:
	case <-time.After(time.Second): t.Fatal("first command did not start")
	}
	if w := request("/v1/trigger/previous", "192.0.2.2:1000"); w.Code != 409 {
		t.Fatalf("overlapping command = %d, want 409", w.Code)
	}
	if w := request("/v1/status/layers", "192.0.2.2:1000"); w.Code != 200 {
		t.Fatalf("read blocked = %d", w.Code)
	}
	if n := mutations.Load(); n != 1 { t.Fatalf("overlapping mutation dispatched: %d", n) }
	// Release the first command without closing the channel twice.
	release <- struct{}{}
	select {
	case w := <-done:
		if w.Code != 204 { t.Fatalf("first command = %d", w.Code) }
	case <-time.After(time.Second): t.Fatal("first command did not finish")
	}
	if w := request("/v1/trigger/previous", "192.0.2.2:1000"); w.Code != 204 {
		t.Fatalf("fresh deliberate command = %d", w.Code)
	}
	if n := mutations.Load(); n != 2 { t.Fatalf("mutation count = %d", n) }
}

func TestBrokenNavigationUsesBundledIndex(t *testing.T) {
	for _, tc := range []struct{ status int; contentType, body, length string }{
		{404, "text/html", "not found", ""},
		{200, "text/plain", "not html", ""},
		{200, "text/html", "", ""},
		{200, "text/html", "truncated", "100"},
	} {
		t.Run(tc.contentType+tc.body, func(t *testing.T) {
			tr := roundTripFunc(func(r *http.Request) (*http.Response, error) {
				h := http.Header{"Content-Type": {tc.contentType}}
				if tc.length != "" { h.Set("Content-Length", tc.length) }
				return response(r, tc.status, h, tc.body), nil
			})
			handler := NewHandlerWithFallback("http://worker.local", "http://device.local", &http.Client{Transport: tr}, "token", fstest.MapFS{"index.html": &fstest.MapFile{Data: []byte("<html>bundled</html>")}})
			r := httptest.NewRequest("GET", "http://proxy.local/", nil)
			r.Header.Set(nativeTokenHeader, "token")
			w := httptest.NewRecorder()
			handler.ServeHTTP(w, r)
			if w.Code != 200 || w.Body.String() != "<html>bundled</html>" { t.Fatalf("fallback: %d %s", w.Code, w.Body.String()) }
		})
	}
}
