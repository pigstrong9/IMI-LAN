package main

import (
	"encoding/base64"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestTokenAuth(t *testing.T) {
	next := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	})
	handler := tokenAuth("secret-token", next)

	cases := []struct {
		name   string
		path   string
		cookie string
		header string
		want   int
	}{
		{"health is open", "/__imi/health", "", "", http.StatusNoContent},
		{"old health is open", "/health", "", "", http.StatusNoContent},
		{"api needs token", "/api/streams", "", "", http.StatusForbidden},
		{"cookie is accepted", "/api/streams", "secret-token", "", http.StatusNoContent},
		{"header is accepted", "/api/streams", "", "secret-token", http.StatusNoContent},
		{"wrong token is rejected", "/api/streams", "nope", "", http.StatusForbidden},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodGet, tc.path, nil)
			if tc.cookie != "" {
				req.AddCookie(&http.Cookie{Name: "imi_app", Value: tc.cookie})
			}
			if tc.header != "" {
				req.Header.Set("X-IMI-Token", tc.header)
			}
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, req)
			if rec.Code != tc.want {
				t.Fatalf("%s: got %d, want %d", tc.path, rec.Code, tc.want)
			}
		})
	}
}

// 安卓版 go2rtc 开了 local_auth：网关反代时必须带上账号密码。
func TestProxyInjectsBasicAuth(t *testing.T) {
	cases := []struct {
		name, user, pass, want string
	}{
		{"with creds", "imi", "s3cret", "Basic " + base64.StdEncoding.EncodeToString([]byte("imi:s3cret"))},
		{"without creds", "", "", ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var got string
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				got = r.Header.Get("Authorization")
				w.WriteHeader(http.StatusNoContent)
			}))
			defer upstream.Close()

			proxy := newProxy(upstream.URL, tc.user, tc.pass, 0)
			rec := httptest.NewRecorder()
			proxy.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api", nil))
			if rec.Code != http.StatusNoContent {
				t.Fatalf("status = %d", rec.Code)
			}
			if got != tc.want {
				t.Fatalf("Authorization = %q, want %q", got, tc.want)
			}
		})
	}
}

// go2rtc 的 /api/ws 会校验 Origin host 与 Host 一致。经外层反代后两者不同，
// 网关必须把 WS 握手的 Origin 归一到入站 Host，否则引擎拒绝升级、前端拿不到流。
// 注意跨域那条必须带 X-Forwarded-*：没有反代标记的跨站握手会被 wsOriginGuard 挡掉。
func TestProxyNormalizesWSOrigin(t *testing.T) {
	cases := []struct {
		name, wsOrigin, wantOrigin string
		forwarded                  string
		isWS                       bool
	}{
		{"ws cross-origin normalized", "https://office.app.example:49408", "http://imi-lan.example", "imi-lan.example", true},
		{"ws no origin still set", "", "http://imi-lan.example", "", true},
		{"ws same origin unchanged", "http://imi-lan.example", "http://imi-lan.example", "", true},
		{"plain api untouched", "https://office.app.example:49408", "https://office.app.example:49408", "imi-lan.example", false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var gotOrigin string
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				gotOrigin = r.Header.Get("Origin")
				w.WriteHeader(http.StatusNoContent)
			}))
			defer upstream.Close()

			proxy := newProxy(upstream.URL, "", "", 0)
			req := httptest.NewRequest(http.MethodGet, "/api/ws", nil)
			req.Host = "imi-lan.example"
			if tc.wsOrigin != "" {
				req.Header.Set("Origin", tc.wsOrigin)
			}
			if tc.forwarded != "" {
				req.Header.Set("X-Forwarded-Host", tc.forwarded)
			}
			if tc.isWS {
				req.Header.Set("Upgrade", "websocket")
				req.Header.Set("Connection", "Upgrade")
			}
			rec := httptest.NewRecorder()
			proxy.ServeHTTP(rec, req)

			if rec.Code != http.StatusNoContent {
				t.Fatalf("status = %d", rec.Code)
			}
			if gotOrigin != tc.wantOrigin {
				t.Fatalf("Origin = %q, want %q", gotOrigin, tc.wantOrigin)
			}
		})
	}
}

// wsOriginGuard 是这套收紧的边界：只有「证明经过反代」或「本来就同源」的 WS 才放行，
// 用户浏览的第三方页面直连网关必须被拒（否则网关等于替它们关掉了引擎的同源校验）。
func TestWSOriginGuard(t *testing.T) {
	cases := []struct {
		name, origin, forwarded, forwardedProto string
		isWS                                    bool
		wantStatus                              int
	}{
		{"direct cross-site ws rejected", "https://evil.example", "", "", true, http.StatusForbidden},
		{"direct cross-site ws rejected with port", "http://192.0.2.9:8080", "", "", true, http.StatusForbidden},
		{"proxied cross-site ws allowed", "https://office.app.example:49408", "imi-lan.example", "", true, http.StatusNoContent},
		{"forwarded proto alone is enough", "https://office.app.example", "", "https", true, http.StatusNoContent},
		{"same-origin ws allowed", "http://imi-lan.example", "", "", true, http.StatusNoContent},
		{"no origin allowed", "", "", "", true, http.StatusNoContent},
		{"plain api is not guarded", "https://evil.example", "", "", false, http.StatusNoContent},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			next := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.WriteHeader(http.StatusNoContent)
			})
			req := httptest.NewRequest(http.MethodGet, "/api/ws", nil)
			req.Host = "imi-lan.example"
			if tc.origin != "" {
				req.Header.Set("Origin", tc.origin)
			}
			if tc.forwarded != "" {
				req.Header.Set("X-Forwarded-Host", tc.forwarded)
			}
			if tc.forwardedProto != "" {
				req.Header.Set("X-Forwarded-Proto", tc.forwardedProto)
			}
			if tc.isWS {
				req.Header.Set("Upgrade", "websocket")
				req.Header.Set("Connection", "Upgrade")
			}
			rec := httptest.NewRecorder()
			wsOriginGuard(next).ServeHTTP(rec, req)

			if rec.Code != tc.wantStatus {
				t.Fatalf("status = %d, want %d", rec.Code, tc.wantStatus)
			}
		})
	}
}

func TestIsStreamPath(t *testing.T) {
	cases := []struct {
		path string
		want bool
	}{
		{"/api/streams", false},
		{"/api/stream", true},
		{"/api/stream/", true},
		{"/api/stream.mp4", true},
		{"/api/streamX", false},
		{"/api/frame.jpeg", true},
		{"/api/hls/index.m3u8", true},
		{"/api/ws", true},
		{"/api/config", false},
		{"/api", false},
	}
	for _, tc := range cases {
		if got := isStreamPath(tc.path); got != tc.want {
			t.Errorf("isStreamPath(%q) = %v, want %v", tc.path, got, tc.want)
		}
	}
}
