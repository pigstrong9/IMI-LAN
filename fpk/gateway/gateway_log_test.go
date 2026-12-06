package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestGatewayLogReturnsTailAndMasksSecrets(t *testing.T) {
	s, path := newTestService(t)
	dir := filepath.Dir(path)
	s.logPath = filepath.Join(dir, "qr-login.log")
	cred := credential{
		PassToken: "pass-token-12345", ServiceToken: "service-token-12345",
		SSecurity: "secret-12345", CUserID: "cuser-12345",
	}
	if err := s.saveToken("1234567890", cred); err != nil {
		t.Fatal(err)
	}
	qrLine := "[qr] rooms failed: HTTP 502 " + cred.ServiceToken + " " + cred.PassToken + "\n"
	if err := os.WriteFile(s.logPath, []byte(qrLine), 0o600); err != nil {
		t.Fatal(err)
	}
	gwLine := "[gateway] cloud request failed " + cred.SSecurity + "\n"
	if err := os.WriteFile(filepath.Join(dir, "gateway.log"), []byte(gwLine), 0o600); err != nil {
		t.Fatal(err)
	}

	mux := http.NewServeMux()
	s.registerLog(mux)
	res := httptest.NewRecorder()
	mux.ServeHTTP(res, httptest.NewRequest(http.MethodGet, "/__imi/gateway-log", nil))
	if res.Code != http.StatusOK {
		t.Fatalf("status = %d", res.Code)
	}
	var body struct {
		OK      bool   `json:"ok"`
		QR      string `json:"qr"`
		Gateway string `json:"gateway"`
	}
	if err := json.Unmarshal(res.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if !body.OK || !strings.Contains(body.QR, "HTTP 502") {
		t.Fatalf("unexpected body: %+v", body)
	}
	if !strings.Contains(body.Gateway, "cloud request failed") {
		t.Fatalf("gateway log missing: %q", body.Gateway)
	}
	for _, secret := range []string{cred.ServiceToken, cred.PassToken, cred.SSecurity, cred.CUserID} {
		if strings.Contains(body.QR, secret) || strings.Contains(body.Gateway, secret) {
			t.Fatalf("secret %q leaked into diagnostics", secret)
		}
	}
}

func TestGatewayLogMissingFilesReturnEmpty(t *testing.T) {
	s, _ := newTestService(t)
	s.logPath = filepath.Join(t.TempDir(), "qr-login.log")
	mux := http.NewServeMux()
	s.registerLog(mux)
	res := httptest.NewRecorder()
	mux.ServeHTTP(res, httptest.NewRequest(http.MethodGet, "/__imi/gateway-log", nil))
	if res.Code != http.StatusOK {
		t.Fatalf("status = %d", res.Code)
	}
	var body struct {
		OK      bool   `json:"ok"`
		QR      string `json:"qr"`
		Gateway string `json:"gateway"`
	}
	if err := json.Unmarshal(res.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if !body.OK || body.QR != "" || body.Gateway != "" {
		t.Fatalf("expected empty logs, got %+v", body)
	}
}

func TestGatewayLogRejectsPost(t *testing.T) {
	s, _ := newTestService(t)
	mux := http.NewServeMux()
	s.registerLog(mux)
	res := httptest.NewRecorder()
	mux.ServeHTTP(res, httptest.NewRequest(http.MethodPost, "/__imi/gateway-log", nil))
	if res.Code != http.StatusMethodNotAllowed {
		t.Fatalf("status = %d, want 405", res.Code)
	}
}
