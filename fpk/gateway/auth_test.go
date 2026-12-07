package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func setupAuth(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	passPath := filepath.Join(dir, "access.pass")
	if err := os.WriteFile(passPath, []byte("secret123"), 0o600); err != nil {
		t.Fatal(err)
	}
	username = "imi"
	passFile = passPath
	secret = []byte("0123456789abcdef0123456789abcdef")
	password = []byte("secret123")
	cookieValue = cookieFor(username, password, secret)
	authEnabled = true
	loginMu.Lock()
	loginAttempts = map[string]*loginAttempt{}
	loginMu.Unlock()
	return passPath
}

func newAuthHandler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/login", loginHandler)
	mux.HandleFunc("/__imi/password", passwordHandler)
	mux.HandleFunc("/__imi/logout", func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusNoContent) })
	mux.HandleFunc("/__imi/health", func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusNoContent) })
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusNoContent) })
	return auth(mux)
}

func doForm(h http.Handler, method, path string, form url.Values) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, path, strings.NewReader(form.Encode()))
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func loginCookie(t *testing.T, h http.Handler) *http.Cookie {
	t.Helper()
	rec := doForm(h, http.MethodPost, "/login", url.Values{"password": {"secret123"}})
	if rec.Code != http.StatusSeeOther {
		t.Fatalf("login status = %d", rec.Code)
	}
	for _, c := range rec.Result().Cookies() {
		if c.Name == cookieName {
			return c
		}
	}
	t.Fatal("login did not set the auth cookie")
	return nil
}

func TestAuthServesLoginPageInsteadOfBasicPrompt(t *testing.T) {
	setupAuth(t)
	h := newAuthHandler()

	req := httptest.NewRequest(http.MethodGet, "/", nil)
	req.Header.Set("Accept", "text/html,application/xhtml+xml")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET / status = %d, want 200", rec.Code)
	}
	if !strings.Contains(rec.Body.String(), "访问密码") {
		t.Fatalf("login page body missing password form: %q", rec.Body.String()[:80])
	}
	if got := rec.Header().Get("WWW-Authenticate"); got != "" {
		t.Fatalf("unexpected Basic challenge %q", got)
	}

	// Static assets are not HTML navigations: fail with 401, not with HTML.
	req = httptest.NewRequest(http.MethodGet, "/app.js", nil)
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("asset status = %d, want 401", rec.Code)
	}
	if got := rec.Header().Get("WWW-Authenticate"); got != "" {
		t.Fatalf("unexpected Basic challenge %q", got)
	}
}

func TestLoginFlow(t *testing.T) {
	setupAuth(t)
	h := newAuthHandler()

	bad := doForm(h, http.MethodPost, "/login", url.Values{"password": {"wrong"}})
	if bad.Code != http.StatusSeeOther || bad.Header().Get("Location") != "/login?e=1" {
		t.Fatalf("bad login = %d %q", bad.Code, bad.Header().Get("Location"))
	}

	cookie := loginCookie(t, h)
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	req.AddCookie(cookie)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusNoContent {
		t.Fatalf("authenticated GET / = %d", rec.Code)
	}
}

func TestLoginRateLimit(t *testing.T) {
	setupAuth(t)
	h := newAuthHandler()

	for i := 0; i < loginMaxFails; i++ {
		doForm(h, http.MethodPost, "/login", url.Values{"password": {"wrong"}})
	}
	rec := doForm(h, http.MethodPost, "/login", url.Values{"password": {"secret123"}})
	if rec.Code != http.StatusSeeOther || rec.Header().Get("Location") != "/login?e=rate" {
		t.Fatalf("expected rate limit redirect, got %d %q", rec.Code, rec.Header().Get("Location"))
	}
}

func TestCrossOriginLoginAllowed(t *testing.T) {
	setupAuth(t)
	h := newAuthHandler()
	// Reverse proxies commonly rewrite Host; the Session cookie is SameSite=Lax,
	// so a cross-site POST cannot authenticate anyway. Make sure login still works.
	req := httptest.NewRequest(http.MethodPost, "/login", strings.NewReader("password=secret123"))
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("Origin", "http://evil.example")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusSeeOther || rec.Header().Get("Location") != "/" {
		t.Fatalf("cross-origin login = %d %q, want 303 /", rec.Code, rec.Header().Get("Location"))
	}
}

func TestPasswordChangeRateLimit(t *testing.T) {
	setupAuth(t)
	h := newAuthHandler()
	cookie := loginCookie(t, h)

	// Failed "current password" checks share the login rate limiter:
	// loginMaxFails wrong attempts succeed in reaching the 403 path, then the
	// limiter locks the source and further attempts get 429.
	for i := 0; i < loginMaxFails; i++ {
		body, _ := json.Marshal(map[string]string{"current": "nope", "next": "newpass1"})
		req := httptest.NewRequest(http.MethodPost, "/__imi/password", strings.NewReader(string(body)))
		req.Header.Set("Content-Type", "application/json")
		req.AddCookie(cookie)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("wrong current password #%d = %d, want 403", i+1, rec.Code)
		}
	}
	body, _ := json.Marshal(map[string]string{"current": "nope", "next": "newpass1"})
	req := httptest.NewRequest(http.MethodPost, "/__imi/password", strings.NewReader(string(body)))
	req.Header.Set("Content-Type", "application/json")
	req.AddCookie(cookie)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusTooManyRequests {
		t.Fatalf("rate limited password change = %d, want 429", rec.Code)
	}

	// The lockout also covers /login for the same source.
	r := doForm(h, http.MethodPost, "/login", url.Values{"password": {"secret123"}})
	if r.Code != http.StatusSeeOther || r.Header().Get("Location") != "/login?e=rate" {
		t.Fatalf("expected shared rate limit on login, got %d %q", r.Code, r.Header().Get("Location"))
	}
}

func TestPasswordChange(t *testing.T) {
	passPath := setupAuth(t)
	h := newAuthHandler()
	oldCookie := loginCookie(t, h)

	// Wrong current password is rejected.
	body, _ := json.Marshal(map[string]string{"current": "nope", "next": "newpass1"})
	req := httptest.NewRequest(http.MethodPost, "/__imi/password", strings.NewReader(string(body)))
	req.Header.Set("Content-Type", "application/json")
	req.AddCookie(oldCookie)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("wrong current password = %d, want 403", rec.Code)
	}

	// Short / newline passwords are rejected.
	for _, next := range []string{"12345", "abc\ndef"} {
		body, _ = json.Marshal(map[string]string{"current": "secret123", "next": next})
		req = httptest.NewRequest(http.MethodPost, "/__imi/password", strings.NewReader(string(body)))
		req.Header.Set("Content-Type", "application/json")
		req.AddCookie(oldCookie)
		rec = httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("invalid new password %q = %d, want 400", next, rec.Code)
		}
	}

	// Successful change writes the file and rotates the cookie.
	body, _ = json.Marshal(map[string]string{"current": "secret123", "next": "newpass1"})
	req = httptest.NewRequest(http.MethodPost, "/__imi/password", strings.NewReader(string(body)))
	req.Header.Set("Content-Type", "application/json")
	req.AddCookie(oldCookie)
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("password change = %d, body=%s", rec.Code, rec.Body.String())
	}
	saved, err := os.ReadFile(passPath)
	if err != nil || string(saved) != "newpass1" {
		t.Fatalf("password file = %q, %v", saved, err)
	}
	var fresh *http.Cookie
	for _, c := range rec.Result().Cookies() {
		if c.Name == cookieName {
			fresh = c
		}
	}
	if fresh == nil || fresh.Value == oldCookie.Value {
		t.Fatal("password change did not rotate the auth cookie")
	}

	// Old cookie must no longer authenticate; the fresh one must.
	req = httptest.NewRequest(http.MethodGet, "/", nil)
	req.Header.Set("Accept", "text/html")
	req.AddCookie(oldCookie)
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "访问密码") {
		t.Fatalf("old cookie still authenticates (status %d)", rec.Code)
	}
	req = httptest.NewRequest(http.MethodGet, "/", nil)
	req.AddCookie(fresh)
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusNoContent {
		t.Fatalf("fresh cookie rejected (status %d)", rec.Code)
	}
}

func TestAuthAllowsPublicPWAStatic(t *testing.T) {
	setupAuth(t)
	h := newAuthHandler()

	for _, path := range []string{
		"/manifest.json",
		"/icon-192.png",
		"/icon-512.png",
		"/apple-touch-icon.png",
		"/favicon.ico",
	} {
		req := httptest.NewRequest(http.MethodGet, path, nil)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusNoContent {
			t.Fatalf("%s status = %d, want 204", path, rec.Code)
		}
	}

	req := httptest.NewRequest(http.MethodGet, "/api/config", nil)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("/api/config status = %d, want 401", rec.Code)
	}
}
