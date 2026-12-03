package main

import (
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
)

// Fake go2rtc: the old instance keeps answering /api for a few probes, then a
// short outage, then the new instance answers. restartEngine must observe the
// outage and wait for several consecutive successes before reporting ready.
func TestRestartEngineWaitsForNewInstance(t *testing.T) {
	var mu sync.Mutex
	gets, newOK := 0, 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/restart":
			w.WriteHeader(http.StatusOK)
			return
		case "/api":
			mu.Lock()
			gets++
			n := gets
			mu.Unlock()
			switch {
			case n <= 4: // old instance still alive
				w.WriteHeader(http.StatusOK)
			case n <= 6: // restart window
				w.WriteHeader(http.StatusServiceUnavailable)
			default: // new instance
				mu.Lock()
				newOK++
				mu.Unlock()
				w.WriteHeader(http.StatusOK)
			}
			return
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	s := &qrService{apiBase: srv.URL}
	if !s.restartEngine() {
		t.Fatal("restartEngine returned false")
	}
	mu.Lock()
	defer mu.Unlock()
	if gets <= 6 {
		t.Fatalf("returned before observing the restart window (gets=%d)", gets)
	}
	if newOK < 3 {
		t.Fatalf("returned after only %d new-instance successes, want >= 3", newOK)
	}
}
