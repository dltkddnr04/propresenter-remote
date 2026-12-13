package server

import (
	"bytes"
	"io/fs"
	"net/http"
	"fmt"
	"strconv"
	"strings"
	"time"
)

const offlinePrefix = "/__pp_offline/"

func isNavigation(path string) bool {
	return path == "/" || path == "/remote" || path == "/remote/"
}

// Hold navigation headers and the bounded HTML body until the upstream
// completes. Static assets and API responses remain streaming.
const maxNavigationBytes = 2 << 20
type navigationWriter struct {
	header http.Header
	body bytes.Buffer
	status int
	failed bool
}
func (w *navigationWriter) Header() http.Header { return w.header }
func (w *navigationWriter) WriteHeader(code int) {
	if code >= 200 && w.status == 0 { w.status = code }
}
func (w *navigationWriter) Write(b []byte) (int, error) {
	if w.status == 0 { w.status = http.StatusOK }
	if w.body.Len()+len(b) > maxNavigationBytes {
		w.failed = true
		return 0, fmt.Errorf("navigation exceeds limit")
	}
	return w.body.Write(b)
}
func (w *navigationWriter) Flush() {}
func (w *navigationWriter) complete(method string) bool {
	if w.failed || w.status != http.StatusOK || !strings.EqualFold(strings.TrimSpace(strings.SplitN(w.header.Get("Content-Type"), ";", 2)[0]), "text/html") { return false }
	if method == http.MethodHead { return true }
	if w.body.Len() == 0 { return false }
	if n, err := strconv.ParseInt(w.header.Get("Content-Length"), 10, 64); err == nil && n != int64(w.body.Len()) { return false }
	return true
}
func captureNavigation(h http.Handler, r *http.Request, w *navigationWriter) {
	defer func() {
		if recovered := recover(); recovered != nil {
			if recovered != http.ErrAbortHandler { panic(recovered) }
			w.failed = true
		}
	}()
	h.ServeHTTP(w, r)
}
func (w *navigationWriter) deliver(dst http.ResponseWriter, method string) {
	for key, values := range w.header { dst.Header()[key] = append([]string(nil), values...) }
	dst.WriteHeader(w.status)
	if method != http.MethodHead { _, _ = dst.Write(w.body.Bytes()) }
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
