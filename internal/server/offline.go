package server

import (
	"bytes"
	"io/fs"
	"net/http"
	"strings"
	"time"
)

const offlinePrefix = "/__pp_offline/"

func isNavigation(path string) bool {
	return path == "/" || path == "/remote" || path == "/remote/"
}

// navigationWriter forwards a successful response immediately, but discards
// an upstream 5xx so the handler can serve the packaged index instead.
// Never mix Worker HTML with bundled JavaScript/CSS after headers commit.
type navigationWriter struct {
	http.ResponseWriter
	committed bool
	failed bool
}

func (w *navigationWriter) WriteHeader(code int) {
	if w.committed || w.failed { return }
	if code < 200 { return }
	if code >= 500 {
		w.failed = true
		return
	}
	w.committed = true
	w.ResponseWriter.WriteHeader(code)
}
func (w *navigationWriter) Write(b []byte) (int, error) {
	if !w.committed && !w.failed { w.WriteHeader(http.StatusOK) }
	if w.failed { return len(b), nil }
	return w.ResponseWriter.Write(b)
}
func (w *navigationWriter) Flush() {
	if w.failed { return }
	if !w.committed { w.WriteHeader(http.StatusOK) }
	_ = http.NewResponseController(w.ResponseWriter).Flush()
}

func (proxy *handler) serveOfflineIndex(w http.ResponseWriter, r *http.Request) {
	// A discarded upstream response may have populated headers, including
	// Content-Length or Set-Cookie. Start with a clean response.
	for key := range w.Header() { w.Header().Del(key) }
	data, err := fs.ReadFile(proxy.fallback, "index.html")
	if err != nil { http.Error(w, "bundled frontend unavailable", http.StatusBadGateway); return }
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Referrer-Policy", "no-referrer")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("X-ProPresenter-Frontend", "bundled")
	w.Header().Add("Set-Cookie", nativeCookie)
	if proxy.apiToken != "" { w.Header().Add("Set-Cookie", nativeTokenCookie(proxy.apiToken)) }
	http.ServeContent(w, r, "index.html", time.Time{}, bytes.NewReader(data))
}

func (proxy *handler) serveOfflineAsset(w http.ResponseWriter, r *http.Request) {
	name := strings.TrimPrefix(r.URL.Path, offlinePrefix)
	// The namespaced Vite build emits its assets under assets/. No directory
	// traversal, source maps outside the bundle, or arbitrary local files.
	if !strings.HasPrefix(name, "assets/") || !fs.ValidPath(name) || strings.ContainsAny(name, "\\%") {
		http.NotFound(w, r)
		return
	}
	data, err := fs.ReadFile(proxy.fallback, name)
	if err != nil { http.NotFound(w, r); return }
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Referrer-Policy", "no-referrer")
	http.ServeContent(w, r, name, time.Time{}, bytes.NewReader(data))
}
