package main

import (
	"context"
	"fmt"
	"net/http"
	"os"
	"sync"
	"time"
)

type backendSupervisor struct {
	mu sync.Mutex
	router *stableBackend
	config backendConfig
	fallback http.Handler
	current *backendProcess
	closed bool
}

func (s *backendSupervisor) replace(ctx context.Context, executable string) error {
	return s.replaceStaged(ctx, executable, "")
}

func (s *backendSupervisor) replaceStaged(ctx context.Context, executable, stagedDir string) error {
	next, err := startBackend(ctx, executable, s.config)
	if err != nil {
		if stagedDir != "" { _ = os.RemoveAll(stagedDir) }
		return err
	}
	next.stagedDir = stagedDir
	ticker := time.NewTicker(50 * time.Millisecond)
	defer ticker.Stop()
	for {
		s.mu.Lock()
		if s.closed || ctx.Err() != nil {
			s.mu.Unlock()
			next.close()
			return fmt.Errorf("backend switch cancelled")
		}
		select {
		case <-next.done:
			s.mu.Unlock()
			next.close()
			return fmt.Errorf("candidate backend exited")
		default:
		}
		if s.router.trySwap(next.handler) {
			old := s.current
			s.current = next
			s.mu.Unlock()
			if old != nil { old.close() }
			go s.watch(next)
			return nil
		}
		s.mu.Unlock()
		select {
		case <-ctx.Done(): next.close(); return ctx.Err()
		case <-next.done: next.close(); return fmt.Errorf("candidate backend exited")
		case <-ticker.C:
		}
	}
}

func (s *backendSupervisor) close() {
	s.mu.Lock()
	s.closed = true
	old := s.current
	s.current = nil
	s.mu.Unlock()
	if old != nil { old.close() }
}

func (s *backendSupervisor) watch(p *backendProcess) {
	<-p.done
	ticker := time.NewTicker(50 * time.Millisecond)
	defer ticker.Stop()
	for {
		s.mu.Lock()
		if s.closed || s.current != p { s.mu.Unlock(); return }
		if s.router.trySwap(s.fallback) {
			s.current = nil
			s.mu.Unlock()
			p.close()
			return
		}
		s.mu.Unlock()
		<-ticker.C
	}
}
