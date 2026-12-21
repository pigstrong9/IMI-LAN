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
// 只有 Origin 与反代声明的外部 Host（X-Forwarded-Host）一致时才归一；
// 仅凭 X-Forwarded-* 存在不再视为可信。
func TestProxyNormalizesWSOrigin(t *testing.T) {
	cases := []struct {
		name, wsOrigin, wantOrigin string
		forwarded                  string
		isWS                       bool
	}{
		{"ws origin matching X-Forwarded-Host normalized", "https://office.app.example:49408", "http://imi-lan.example", "office.app.example:49408", true},
		{"ws cross-origin not matching X-Forwarded-Host untouched", "https://evil.example", "https://evil.example", "imi-lan.example", true},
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

// wsOriginGuard 是这套收紧的边界：只有同源、或 Origin 与反代声明的外部 Host 一致的 WS 才放行。
// 「带着 X-Forwarded-For/Proto」本身不能作为可信证据——反代会给所有请求都加这些头。
func TestWSOriginGuard(t *testing.T) {
	cases := []struct {
		name, origin, forwarded, forwardedProto, secFetchSite string
		isWS                                                  bool
		wantStatus                                            int
	}{
		{"direct cross-site ws rejected", "https://evil.example", "", "", "", true, http.StatusForbidden},
		{"direct cross-site ws rejected with port", "http://192.0.2.9:8080", "", "", "", true, http.StatusForbidden},
		{"proxied cross-site ws rejected (xfh mismatch)", "https://office.app.example:49408", "imi-lan.example", "", "", true, http.StatusForbidden},
		{"proxied cross-site ws rejected (xff/proto alone is not trust)", "https://office.app.example", "", "https", "", true, http.StatusForbidden},
		{"proxied same-origin via X-Forwarded-Host allowed", "https://office.app.example:49408", "office.app.example:49408", "", "", true, http.StatusNoContent},
		{"sec-fetch-site cross-site rejected even with xfh", "https://office.app.example:49408", "office.app.example:49408", "", "cross-site", true, http.StatusForbidden},
		{"same-origin ws allowed", "http://imi-lan.example", "", "", "", true, http.StatusNoContent},
		{"no origin allowed", "", "", "", "", true, http.StatusNoContent},
		{"plain api is not guarded", "https://evil.example", "", "", "", false, http.StatusNoContent},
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
			if tc.secFetchSite != "" {
				req.Header.Set("Sec-Fetch-Site", tc.secFetchSite)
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

func TestSameOriginReverseProxy(t *testing.T) {
	oldProxy, oldForwarded := trustProxy, trustForwardedHost
	defer func() { trustProxy, trustForwardedHost = oldProxy, oldForwarded }()
	trustProxy, trustForwardedHost = false, false

	mk := func(origin, host, xfh string) *http.Request {
		r := httptest.NewRequest(http.MethodPut, "/recording/settings", nil)
		if origin != "" {
			r.Header.Set("Origin", origin)
		}
		if xfh != "" {
			r.Header.Set("X-Forwarded-Host", xfh)
		}
		r.Host = host
		return r
	}

	// 直连：Origin == Host 放行；不同源拒绝（无论是否 trust-proxy）
	if !sameOrigin(mk("http://nas:1984", "nas:1984", "")) {
		t.Fatal("same-origin direct should pass")
	}
	if sameOrigin(mk("http://evil.example", "nas:1984", "")) {
		t.Fatal("cross-origin direct should be rejected")
	}
	// 反代改写 Host：未开启 trust-proxy 时仍拒绝（防止伪造 XFH 绕过 CSRF）
	if sameOrigin(mk("https://nas.example.com", "127.0.0.1:1984", "nas.example.com")) {
		t.Fatal("forwarded host must not be trusted when trust-proxy is off")
	}
	// 开启 trust-proxy 后，Origin 命中反代声明的外部 Host 才放行
	trustProxy = true
	if !sameOrigin(mk("https://nas.example.com", "127.0.0.1:1984", "nas.example.com")) {
		t.Fatal("forwarded host should be trusted when trust-proxy is on")
	}
	if sameOrigin(mk("https://evil.example", "127.0.0.1:1984", "nas.example.com")) {
		t.Fatal("origin not matching forwarded host must still be rejected")
	}

	// -trust-forwarded-host 与 trust-proxy 解耦：只信任来自回环地址的反代
	trustProxy = false
	trustForwardedHost = true
	loop := mk("https://nas.example.com", "127.0.0.1:1984", "nas.example.com")
	loop.RemoteAddr = "127.0.0.1:51234"
	if !sameOrigin(loop) {
		t.Fatal("loopback reverse proxy forwarded host should be trusted with -trust-forwarded-host")
	}
	remote := mk("https://nas.example.com", "127.0.0.1:1984", "nas.example.com")
	remote.RemoteAddr = "192.168.1.50:51234"
	if sameOrigin(remote) {
		t.Fatal("non-loopback request must not trust forwarded host")
	}
	evil := mk("https://evil.example", "127.0.0.1:1984", "nas.example.com")
	evil.RemoteAddr = "127.0.0.1:51234"
	if sameOrigin(evil) {
		t.Fatal("origin not matching forwarded host must still be rejected")
	}
}

func TestSameOriginHostPortNormalization(t *testing.T) {
	oldProxy, oldForwarded := trustProxy, trustForwardedHost
	defer func() { trustProxy, trustForwardedHost = oldProxy, oldForwarded }()
	trustProxy, trustForwardedHost = true, false

	mk := func(origin, host, xfh string) *http.Request {
		r := httptest.NewRequest(http.MethodPut, "/recording/settings", nil)
		r.Header.Set("Origin", origin)
		if xfh != "" {
			r.Header.Set("X-Forwarded-Host", xfh)
		}
		r.Host = host
		return r
	}
	// 默认端口写法等价：https 的 :443 与省略端口视为相同
	if !sameOrigin(mk("https://nas.example.com:443", "127.0.0.1:1984", "nas.example.com")) {
		t.Fatal("default https port should be normalized")
	}
	if !sameOrigin(mk("http://nas.example.com:80", "nas.example.com", "")) {
		t.Fatal("default http port should be normalized")
	}
	// 非默认端口必须一致（XFH 缺少端口不能匹配 :8443）
	if sameOrigin(mk("https://nas.example.com:8443", "127.0.0.1:1984", "nas.example.com")) {
		t.Fatal("non-default origin port must not match port-less forwarded host")
	}
	if !sameOrigin(mk("https://nas.example.com:8443", "127.0.0.1:1984", "nas.example.com:8443")) {
		t.Fatal("matching non-default port should pass")
	}
}
