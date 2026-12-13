package main

import (
	"context"
	"fmt"
	"sync"
	"time"
)

type backendSupervisor struct {
	mu sync.Mutex
	router *stableBackend
	config backendConfig
	current *backendProcess
	closed bool
}

func (s *backendSupervisor) replace(ctx context.Context, executable string) error {
	next, err := startBackend(ctx, executable, s.config)
	if err != nil { return err }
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
