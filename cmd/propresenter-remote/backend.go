package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net"
	"net/http"
	"net/http/httputil"
	"os"
	"os/exec"
	"path/filepath"
	"sync"
	"time"

	"github.com/dltkddnr04/propresenter-remote/internal/server"
)

// stableBackend owns the public listener's routing identity. A generation is
// changed only between requests; no request can execute across two generations.
type stableBackend struct {
	mu sync.Mutex
	handler http.Handler
	assets map[string]http.Handler
	active int
	closed bool
}

func (s *stableBackend) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	if s.closed || s.handler == nil {
		s.mu.Unlock()
		http.Error(w, "backend unavailable", http.StatusServiceUnavailable)
		return
	}
	h := s.handler
	if retained := s.assets[r.URL.Path]; retained != nil { h = retained }
	s.active++
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		s.active--
		s.mu.Unlock()
	}()
	h.ServeHTTP(w, r)
}

// trySwap never interrupts existing requests and never delays a new request
// behind a long drain. The caller keeps the old generation alive on failure.
func (s *stableBackend) trySwap(next http.Handler) bool {
	return s.trySwapWithAssets(next,nil)
}

func (s *stableBackend) trySwapWithAssets(next http.Handler, assets map[string]http.Handler) bool {
	if next == nil { return false }
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed || s.active != 0 { return false }
	s.handler = next
	if s.assets == nil { s.assets = make(map[string]http.Handler) }
	for path, handler := range assets { s.assets[path] = handler }
	return true
}

type backendConfig struct {
	Socket string
	WorkerURL string
	ProPresenterURL string
	Token string
}

type backendProcess struct {
	handler http.Handler
	transport *http.Transport
	stdin io.WriteCloser
	cmd *exec.Cmd
	done chan struct{}
	dir string
	stagedDir string
	once sync.Once
}

func startBackend(ctx context.Context, executable string, cfg backendConfig) (*backendProcess, error) {
	dir, err := os.MkdirTemp("/tmp", "pp-backend-")
	if err != nil { return nil, err }
	cfg.Socket = filepath.Join(dir, "backend.sock")
	cmd := exec.Command(executable, "--internal-backend")
	cmd.Stderr = os.Stderr
	stdin, err := cmd.StdinPipe()
	if err != nil { os.RemoveAll(dir); return nil, err }
	if err := cmd.Start(); err != nil { stdin.Close(); os.RemoveAll(dir); return nil, err }
	p := &backendProcess{stdin: stdin, cmd: cmd, done: make(chan struct{}), dir: dir}
	go func() { _ = cmd.Wait(); close(p.done) }()
	fail := func(err error) (*backendProcess, error) { p.close(); return nil, err }
	if err := json.NewEncoder(stdin).Encode(cfg); err != nil { return fail(err) }
	dial := func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "unix", cfg.Socket)
	}
	t := &http.Transport{
		DialContext: dial,
		DisableKeepAlives: true, // do not replay mutating GETs on a reused outer connection
		DisableCompression: true,
		ResponseHeaderTimeout: outboundHTTPTimeout + time.Second,
	}
	p.transport = t
	proxy := &httputil.ReverseProxy{
		Director: func(r *http.Request) {
			r.URL.Scheme = "http"
			r.URL.Host = "backend.invalid"
			// Preserve the original public Host for the backend's origin checks.
		},
		Transport: t,
		ErrorHandler: func(w http.ResponseWriter, _ *http.Request, _ error) {
			http.Error(w, "backend unavailable", http.StatusBadGateway)
		},
	}
	p.handler = proxy
	ticker := time.NewTicker(25 * time.Millisecond)
	defer ticker.Stop()
	for {
		probeCtx, cancel := context.WithTimeout(ctx, 250*time.Millisecond)
		req, _ := http.NewRequestWithContext(probeCtx, http.MethodGet, "http://backend.invalid/v1/status/layers", nil)
		resp, err := t.RoundTrip(req)
		if err == nil {
			resp.Body.Close()
			if resp.StatusCode == http.StatusUnauthorized {
				cancel()
				return p, nil
			}
		}
		cancel()
		select {
		case <-ctx.Done(): return fail(ctx.Err())
		case <-p.done: return fail(fmt.Errorf("backend exited before readiness"))
		case <-ticker.C:
		}
	}
}

func (p *backendProcess) close() {
	p.once.Do(func() {
		_ = p.stdin.Close()
		select {
		case <-p.done:
		case <-time.After(2 * time.Second):
			_ = p.cmd.Process.Kill()
			<-p.done
		}
		if p.transport != nil { p.transport.CloseIdleConnections() }
		_ = os.RemoveAll(p.dir)
		if p.stagedDir != "" { _ = os.RemoveAll(p.stagedDir) }
	})
}

// The child receives the pairing token via an anonymous stdin pipe, never via
// command-line arguments. Closing that pipe also terminates an orphaned child.
func runBackend(input io.Reader) error {
	var cfg backendConfig
	decoder := json.NewDecoder(input)
	if err := decoder.Decode(&cfg); err != nil { return err }
	if cfg.Token == "" || cfg.Socket == "" { return fmt.Errorf("invalid backend configuration") }
	if err := validateURL(cfg.WorkerURL); err != nil { return err }
	if err := validateURL(cfg.ProPresenterURL); err != nil { return err }
	l, err := net.Listen("unix", cfg.Socket)
	if err != nil { return err }
	defer l.Close()
	if err := os.Chmod(cfg.Socket, 0600); err != nil { return err }
	h := server.NewHandlerWithFallback(cfg.WorkerURL, cfg.ProPresenterURL, &http.Client{Timeout: outboundHTTPTimeout}, cfg.Token, bundledFrontend())
	s := &http.Server{Handler: h, ReadHeaderTimeout: 5 * time.Second, IdleTimeout: 60 * time.Second, MaxHeaderBytes: 1 << 20}
	go func() {
		_, _ = io.Copy(io.Discard, input)
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = s.Shutdown(ctx)
	}()
	err = s.Serve(l)
	if errors.Is(err, http.ErrServerClosed) { return nil }
	return err
}

 // Keep content-addressed offline assets from previous generations available
 // until this controller exits, including the HTML-to-assets handoff window.
func offlineAssetRoutes(root fs.FS, h http.Handler) map[string]http.Handler {
	if root == nil { return nil }
	routes := make(map[string]http.Handler)
	_ = fs.WalkDir(root, "assets", func(path string, entry fs.DirEntry, err error) error {
		if err != nil { return err }
		if entry.Type().IsRegular() { routes["/__pp_offline/"+path] = h }
		return nil
	})
	return routes
}
