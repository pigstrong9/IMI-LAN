// imi-gateway：fnOS 版的单端口入口。
//
// 浏览器只访问 :1984：网关负责密码校验、网页静态文件、go2rtc API/WebSocket 反代，
// 以及把 /qr、/rooms 反代到只监听回环地址的二维码助手。
package main

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"crypto/subtle"
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"flag"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"os/signal"
	"path"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"
)

//go:embed login.html
var loginHTML []byte

const cookieName = "imi_auth"

// version 由 fpk/build.py 用 -ldflags "-X main.version=..." 注入（取自 manifest）。
// 未注入时保持 "dev"：前端据此判断能否自动比对版本，见 web-app/src/lib/update.js。
var version = "dev"

const (
	loginMaxFails = 5
	loginBlockFor = 30 * time.Second

	// 失败记录的保留时长与触发清理的条目上限：只有失败的 IP 会进表，
	// 正常流量不会增长；到达上限后惰性清理过期条目，防止无界增长。
	attemptTTL     = 10 * time.Minute
	attemptMaxKeys = 4096
)

var (
	username    string
	passFile    string
	secret      []byte
	authEnabled bool

	credMu      sync.RWMutex
	password    []byte
	cookieValue string
)

func fileExists(p string) bool {
	st, err := os.Stat(p)
	return err == nil && !st.IsDir()
}

func readSecret(path string) []byte {
	raw, err := os.ReadFile(path)
	if err != nil {
		log.Fatalf("read %s: %v", path, err)
	}
	return []byte(strings.TrimRight(string(raw), "\r\n"))
}

func cookieFor(user string, pass, secret []byte) string {
	mac := hmac.New(sha256.New, secret)
	mac.Write([]byte(user))
	mac.Write([]byte{0})
	mac.Write(pass)
	return "v1." + hex.EncodeToString(mac.Sum(nil))
}

func currentPassword() []byte {
	credMu.RLock()
	defer credMu.RUnlock()
	return password
}

func currentCookie() string {
	credMu.RLock()
	defer credMu.RUnlock()
	return cookieValue
}

func hasValidCookie(r *http.Request) bool {
	c, err := r.Cookie(cookieName)
	return err == nil && hmac.Equal([]byte(c.Value), []byte(currentCookie()))
}

func validBasic(r *http.Request) bool {
	user, pass, ok := r.BasicAuth()
	if !ok {
		return false
	}
	userOK := subtle.ConstantTimeCompare([]byte(user), []byte(username))
	passOK := subtle.ConstantTimeCompare([]byte(pass), currentPassword())
	return userOK&passOK == 1
}

func isSecure(r *http.Request) bool {
	return r.TLS != nil || strings.EqualFold(r.Header.Get("X-Forwarded-Proto"), "https")
}

// PWA static assets are public on purpose: browsers fetch the manifest and
// icons without a session cookie, and a 401 here breaks the install prompt.
var publicStaticPaths = map[string]bool{
	"/manifest.json":        true,
	"/icon-192.png":         true,
	"/icon-512.png":         true,
	"/apple-touch-icon.png": true,
	"/favicon.ico":          true,
}

func auth(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/__imi/health" || r.URL.Path == "/__imi/logout" || r.URL.Path == "/login" || publicStaticPaths[r.URL.Path] {
			next.ServeHTTP(w, r)
			return
		}
		if hasValidCookie(r) {
			next.ServeHTTP(w, r)
			return
		}
		// Keep Basic for scripts, but never challenge the browser: navigations get
		// the HTML login page so the fixed internal username is not exposed.
		if validBasic(r) {
			setCookie(w, r, currentCookie())
			next.ServeHTTP(w, r)
			return
		}
		if wantsHTML(r) {
			serveLogin(w, r)
			return
		}
		http.Error(w, "需要访问密码", http.StatusUnauthorized)
	})
}

// Browser navigations (and the SPA root) get a password form instead of a 401.
func wantsHTML(r *http.Request) bool {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		return false
	}
	if r.URL.Path == "/" {
		return true
	}
	return strings.Contains(r.Header.Get("Accept"), "text/html")
}

func serveLogin(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	if r.Method == http.MethodHead {
		w.WriteHeader(http.StatusOK)
		return
	}
	_, _ = w.Write(loginHTML)
}

func setCookie(w http.ResponseWriter, r *http.Request, value string) {
	http.SetCookie(w, &http.Cookie{
		Name:     cookieName,
		Value:    value,
		Path:     "/",
		HttpOnly: true,
		Secure:   isSecure(r),
		SameSite: http.SameSiteLaxMode,
		MaxAge:   30 * 24 * 3600,
	})
}

// sameOrigin 判断写请求是否与本网关同源。直连时比较 Origin 与 Host（忽略默认端口
// 写法差异）；经 fnOS 反代/外部门户转发后 Host 常被改写为内部地址，此时 Origin 与
// r.Host 必然不等，合法写操作会恒 403。仅在显式声明位于可信反代之后时，才额外接受
// 反代声明的外部 Host（X-Forwarded-Host / Forwarded host=）：
//   - -trust-proxy：完全信任转发头（并用于 X-Forwarded-For 限速键）；
//   - -trust-forwarded-host：仅当请求来自回环地址（本机反代）时信任转发 Host，
//     与限速解耦，作为 fnOS 默认启动配置的安全选项。
//
// 未开启时仍严格按 r.Host 比较，避免伪造转发头绕过 CSRF。
func sameOrigin(r *http.Request) bool {
	origin := r.Header.Get("Origin")
	if origin == "" {
		return true
	}
	u, err := url.Parse(origin)
	if err != nil {
		return false
	}
	if sameHostPort(u.Host, r.Host, u.Scheme) {
		return true
	}
	if acceptsForwardedHost(r) {
		for _, h := range forwardedHosts(r) {
			if sameHostPort(u.Host, h, u.Scheme) {
				return true
			}
		}
	}
	log.Printf("[security] 同源校验拒绝：origin=%q host=%q xfh=%q forwarded=%q",
		origin, r.Host, r.Header.Get("X-Forwarded-Host"), r.Header.Get("Forwarded"))
	return false
}

// acceptsForwardedHost 判断当前请求是否允许采信反代声明的 X-Forwarded-Host。
func acceptsForwardedHost(r *http.Request) bool {
	if trustProxy {
		return true
	}
	if !trustForwardedHost {
		return false
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		host = r.RemoteAddr
	}
	ip := net.ParseIP(strings.Trim(host, "[]"))
	return ip != nil && ip.IsLoopback()
}

// normalizeHostPort 把 host[:port] 归一化为「小写主机:端口」；缺省端口按 scheme 补 80/443。
func normalizeHostPort(hostport, scheme string) string {
	hostport = strings.TrimSpace(hostport)
	host, port, err := net.SplitHostPort(hostport)
	if err != nil {
		host = strings.Trim(hostport, "[]")
		port = ""
	}
	if port == "" {
		switch strings.ToLower(scheme) {
		case "https", "wss":
			port = "443"
		default:
			port = "80"
		}
	}
	return strings.ToLower(host) + ":" + port
}

// sameHostPort 按 Origin 的 scheme 归一化后比较两个 host[:port]。
func sameHostPort(a, b, scheme string) bool {
	return normalizeHostPort(a, scheme) == normalizeHostPort(b, scheme)
}

type loginAttempt struct {
	fails        int
	lastSeen     time.Time
	blockedUntil time.Time
}

var (
	loginMu       sync.Mutex
	loginAttempts = map[string]*loginAttempt{}
)

// trustProxy 只在网关确实位于可信反向代理之后时由 -trust-proxy 打开：
// 此时按 X-Forwarded-For 的第一跳限速。默认关闭——代理后所有请求共享
// 代理地址一个桶，而直接暴露时 XFF 可被任意伪造来绕过限速。
var trustProxy bool

// trustForwardedHost 与 trustProxy 解耦：仅对来自回环地址（本机反代）的请求采信
// X-Forwarded-Host/Forwarded host，用于同源写校验，不影响登录限速键。
var trustForwardedHost bool

func loginKey(r *http.Request) string {
	if trustProxy {
		if xff := r.Header.Get("X-Forwarded-For"); xff != "" {
			if i := strings.IndexByte(xff, ','); i >= 0 {
				xff = xff[:i]
			}
			if xff = strings.TrimSpace(xff); xff != "" {
				return xff
			}
		}
	}
	if host, _, err := net.SplitHostPort(r.RemoteAddr); err == nil {
		return host
	}
	return r.RemoteAddr
}

func purgeAttemptsLocked(now time.Time) {
	if len(loginAttempts) < attemptMaxKeys {
		return
	}
	for k, a := range loginAttempts {
		if now.Sub(a.lastSeen) > attemptTTL && now.After(a.blockedUntil) {
			delete(loginAttempts, k)
		}
	}
	// 清理过期项后仍到上限（例如 -trust-proxy 下伪造 XFF 灌入新键）时逐出最久未见的一条，
	// 保证 map 大小有界，不会被灌到无界增长。
	for len(loginAttempts) >= attemptMaxKeys {
		var oldestKey string
		var oldest time.Time
		for k, a := range loginAttempts {
			if oldestKey == "" || a.lastSeen.Before(oldest) {
				oldestKey, oldest = k, a.lastSeen
			}
		}
		if oldestKey == "" {
			break
		}
		delete(loginAttempts, oldestKey)
	}
}

func loginAllowed(r *http.Request) bool {
	loginMu.Lock()
	defer loginMu.Unlock()
	a := loginAttempts[loginKey(r)]
	return a == nil || !time.Now().Before(a.blockedUntil)
}

func recordLoginFailure(r *http.Request) {
	loginMu.Lock()
	defer loginMu.Unlock()
	now := time.Now()
	key := loginKey(r)
	a := loginAttempts[key]
	if a == nil {
		a = &loginAttempt{}
		loginAttempts[key] = a
	}
	a.lastSeen = now
	a.fails++
	if a.fails >= loginMaxFails {
		a.blockedUntil = now.Add(loginBlockFor)
		a.fails = 0
	}
	purgeAttemptsLocked(now)
}

func clearLoginFailures(r *http.Request) {
	loginMu.Lock()
	delete(loginAttempts, loginKey(r))
	loginMu.Unlock()
}

func loginHandler(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet, http.MethodHead:
		serveLogin(w, r)
		return
	case http.MethodPost:
	default:
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	// A Host/Origin mismatch is common behind fnOS' reverse proxy and would hide
	// the real password error. CSRF is already covered: the session cookie is
	// SameSite=Lax (cross-site POSTs never carry it) and login is rate-limited.
	if !sameOrigin(r) {
		log.Printf("[auth] cross-origin POST allowed origin=%q host=%q path=%s", r.Header.Get("Origin"), r.Host, r.URL.Path)
	}
	if !loginAllowed(r) {
		http.Redirect(w, r, "/login?e=rate", http.StatusSeeOther)
		return
	}
	// 未认证接口：限制请求体大小，避免 10MB 放大与 ParseForm 静默忽略错误
	r.Body = http.MaxBytesReader(w, r.Body, 8<<10)
	if err := r.ParseForm(); err != nil {
		http.Error(w, "bad request", http.StatusBadRequest)
		return
	}
	if subtle.ConstantTimeCompare([]byte(r.FormValue("password")), currentPassword()) != 1 {
		recordLoginFailure(r)
		http.Redirect(w, r, "/login?e=1", http.StatusSeeOther)
		return
	}
	clearLoginFailures(r)
	setCookie(w, r, currentCookie())
	http.Redirect(w, r, "/", http.StatusSeeOther)
}

// passwordHandler sits behind auth. Rotating the cookie MAC invalidates every
// other logged-in device; the current client gets a fresh cookie.
func passwordHandler(w http.ResponseWriter, r *http.Request) {
	if !authEnabled {
		http.NotFound(w, r)
		return
	}
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	// A Host/Origin mismatch is common behind fnOS' reverse proxy and would hide
	// the real password error. CSRF is already covered: the session cookie is
	// SameSite=Lax (cross-site POSTs never carry it) and login is rate-limited.
	if !sameOrigin(r) {
		log.Printf("[auth] cross-origin POST allowed origin=%q host=%q path=%s", r.Header.Get("Origin"), r.Host, r.URL.Path)
	}
	// 「当前密码」校验与登录共用同一套限速：持有会话的攻击者（如共用设备）
	// 不能无限次爆破当前密码。错误当前密码也计入登录失败次数。
	if !loginAllowed(r) {
		http.Error(w, "尝试次数过多，请稍后再试", http.StatusTooManyRequests)
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, 64<<10)
	var body struct {
		Current string `json:"current"`
		Next    string `json:"next"`
	}
	if strings.Contains(r.Header.Get("Content-Type"), "application/json") {
		_ = json.NewDecoder(r.Body).Decode(&body)
	} else {
		_ = r.ParseForm()
		body.Current = r.FormValue("current")
		body.Next = r.FormValue("next")
	}
	if subtle.ConstantTimeCompare([]byte(body.Current), currentPassword()) != 1 {
		recordLoginFailure(r)
		http.Error(w, "当前密码错误", http.StatusForbidden)
		return
	}
	clearLoginFailures(r)
	next := []byte(body.Next)
	if len(next) < 6 || strings.ContainsAny(string(next), "\r\n") {
		http.Error(w, "新密码至少 6 位且不能包含换行", http.StatusBadRequest)
		return
	}
	if passFile == "" {
		http.Error(w, "密码文件未配置", http.StatusInternalServerError)
		return
	}
	tmp := passFile + ".tmp"
	if err := os.WriteFile(tmp, next, 0600); err != nil {
		http.Error(w, "写入密码失败", http.StatusInternalServerError)
		return
	}
	if err := os.Rename(tmp, passFile); err != nil {
		_ = os.Remove(tmp)
		http.Error(w, "写入密码失败", http.StatusInternalServerError)
		return
	}
	_ = os.Chmod(passFile, 0600)

	credMu.Lock()
	password = next
	cookieValue = cookieFor(username, password, secret)
	fresh := cookieValue
	credMu.Unlock()

	setCookie(w, r, fresh)
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	_ = json.NewEncoder(w).Encode(map[string]any{"ok": true})
}

func securityHeaders(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "no-referrer")
		// 禁止被第三方站点 iframe 嵌套（点击劫持）；同源自嵌套保留
		w.Header().Set("X-Frame-Options", "SAMEORIGIN")
		w.Header().Set("Content-Security-Policy", "frame-ancestors 'self'")
		next.ServeHTTP(w, r)
	})
}

func tokenAuth(token string, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// 健康检查不要求令牌，便于客户端启动阶段探测（也用于确认端口上是自己的网关）
		if r.URL.Path == "/health" || r.URL.Path == "/__imi/health" {
			next.ServeHTTP(w, r)
			return
		}
		got := ""
		if c, err := r.Cookie("imi_app"); err == nil {
			got = c.Value
		}
		if got == "" {
			got = r.Header.Get("X-IMI-Token")
		}
		if subtle.ConstantTimeCompare([]byte(got), []byte(token)) != 1 {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		next.ServeHTTP(w, r)
	})
}

// 只有这些路径需要逐 write 立即刷。JSON 接口也走 -1 会让大流量时
// 系统调用数暴涨（NAS 的 ARM/x86 小核更明显）。
func isStreamPath(path string) bool {
	for _, prefix := range []string{"/api/stream", "/api/frame", "/api/hls", "/api/mp4", "/api/ws"} {
		if path == prefix || strings.HasPrefix(path, prefix+"/") || strings.HasPrefix(path, prefix+".") {
			return true
		}
	}
	return false
}

// basicAuthTransport 给发往 go2rtc 的请求补上 Basic Auth。
// go2rtc 在 local_auth: true 时连回环地址也要认证（Android 回环端口是所有应用共享的）。
type basicAuthTransport struct {
	user, pass string
	base       http.RoundTripper
}

func (t basicAuthTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	r := req.Clone(req.Context())
	r.SetBasicAuth(t.user, t.pass)
	return t.base.RoundTrip(r)
}

// isWSUpgrade 判断这是不是一个 WebSocket 升级请求。
func isWSUpgrade(r *http.Request) bool {
	return strings.EqualFold(r.Header.Get("Upgrade"), "websocket")
}

// wsOriginTrusted 判断一个 WS 握手的 Origin 能否安全地归一到入站 Host。
//
// go2rtc 的 /api/ws 要求 Origin 的 host 等于 Host，经 fnOS 反代或外部门户转发后
// 两者必然不一致，所以网关必须改写。但「无条件改写」等于替所有来源关掉引擎的同源
// 校验：用户正在浏览的别的网站也能直连本网关建立 WS（经典 CSWSH）。
//
// 判定顺序（越靠前越不可由页面脚本伪造）：
//  1. Sec-Fetch-Site：浏览器强制添加、JS 改不了。cross-site 一律拒绝。
//  2. Origin 为空：非浏览器客户端，没有同源语义。
//  3. Origin 的 host 等于入站 Host：本来就同源。
//  4. Origin 的 host 等于反代声明的外部 Host（X-Forwarded-Host 第一跳 /
//     Forwarded 的 host= 参数）。
//
// 注意：X-Forwarded-For / X-Forwarded-Proto 会被几乎所有反代无条件附加，
// 不能作为「请求可信」的证据——否则反代之后跨站 WS 会全部被放行。
func wsOriginTrusted(r *http.Request) bool {
	if site := strings.ToLower(strings.TrimSpace(r.Header.Get("Sec-Fetch-Site"))); site == "cross-site" {
		return false
	}
	return wsOriginMatchesKnownHost(r)
}

func wsOriginMatchesKnownHost(r *http.Request) bool {
	origin := r.Header.Get("Origin")
	if origin == "" {
		return true
	}
	u, err := url.Parse(origin)
	if err != nil || u.Host == "" {
		return false
	}
	if strings.EqualFold(u.Host, r.Host) {
		return true
	}
	for _, h := range forwardedHosts(r) {
		if strings.EqualFold(u.Host, h) {
			return true
		}
	}
	return false
}

// forwardedHosts 取反代声明的外部 Host：X-Forwarded-Host 取第一跳，Forwarded 取 host= 参数。
func forwardedHosts(r *http.Request) []string {
	var out []string
	if xfh := r.Header.Get("X-Forwarded-Host"); xfh != "" {
		if i := strings.IndexByte(xfh, ','); i >= 0 {
			xfh = xfh[:i]
		}
		if xfh = strings.TrimSpace(xfh); xfh != "" {
			out = append(out, xfh)
		}
	}
	for _, part := range strings.Split(r.Header.Get("Forwarded"), ",") {
		for _, kv := range strings.Split(part, ";") {
			kv = strings.TrimSpace(kv)
			if len(kv) > 5 && strings.EqualFold(kv[:5], "host=") {
				if h := strings.Trim(strings.TrimSpace(kv[5:]), `"`); h != "" {
					out = append(out, h)
				}
			}
		}
	}
	return out
}

// wsOriginGuard 在转发前挡掉直连的跨站 WS 握手（见 wsOriginTrusted）。
// 放在这张网里而不是只依赖 Director，是因为 Director 没法返回错误、只能改写请求；
// 拒绝必须发生在转发之前，才不会被当成一次正常的上游连接。
func wsOriginGuard(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if isWSUpgrade(r) && !wsOriginTrusted(r) {
			log.Printf("reject cross-site ws: host=%q origin=%q", r.Host, r.Header.Get("Origin"))
			http.Error(w, "跨站 WebSocket 被拒绝", http.StatusForbidden)
			return
		}
		next.ServeHTTP(w, r)
	})
}

// flush 语义：-1 = 每次 write 立即刷（流式），0 = 交给标准库默认节奏。
func newProxy(raw, user, pass string, flush time.Duration) *httputil.ReverseProxy {
	target, err := url.Parse(raw)
	if err != nil {
		log.Fatalf("bad upstream %q: %v", raw, err)
	}
	proxy := httputil.NewSingleHostReverseProxy(target)

	// go2rtc 的 /api/ws 默认启用同源校验：Origin 的 host 必须等于请求的 Host，
	// 否则拒绝握手（"request origin not allowed by Upgrader.CheckOrigin"）。
	// 经 fnOS 反代或外部门户转发后，浏览器 Origin 是外层域名，Host 被改成网关域名，
	// 两者必然不一致。网关侧已有密码鉴权，这里把 WS 请求的 Origin 归一到入站 Host，
	// 让 go2rtc 的同源判断通过；只对升级为 WebSocket、且 wsOriginTrusted 认可的
	// 请求动手，不影响普通 API。
	baseDirector := proxy.Director
	proxy.Director = func(req *http.Request) {
		baseDirector(req)
		if !isWSUpgrade(req) || !wsOriginTrusted(req) {
			return
		}
		host := req.Host
		if host == "" {
			host = req.URL.Host
		}
		if host != "" {
			req.Header.Set("Origin", "http://"+host)
		}
	}

	if flush != 0 {
		proxy.FlushInterval = flush
	}
	if user != "" {
		proxy.Transport = basicAuthTransport{user: user, pass: pass, base: http.DefaultTransport}
	}
	proxy.ErrorHandler = func(w http.ResponseWriter, r *http.Request, err error) {
		log.Printf("upstream %s %s: %v", r.Method, r.URL.Path, err)
		http.Error(w, "服务未启动或暂时不可用", http.StatusBadGateway)
	}
	return proxy
}

func listenNetwork(allowIPv6 bool) string {
	if allowIPv6 {
		return "tcp"
	}
	return "tcp4"
}

func main() {
	var (
		listen         = flag.String("listen", "0.0.0.0:1984", "listen address")
		listenIPv6     = flag.Bool("listen-ipv6", false, "also listen on IPv6 (dual-stack); OFF by default to avoid exposing the service on public IPv6")
		staticDir      = flag.String("static", "", "web root directory")
		go2rtcAddr     = flag.String("go2rtc", "http://127.0.0.1:1986", "go2rtc upstream")
		go2rtcUser     = flag.String("go2rtc-user", "", "basic auth user for the go2rtc API (when local_auth is on)")
		go2rtcPass     = flag.String("go2rtc-pass", "", "basic auth password for the go2rtc API")
		go2rtcPassFile = flag.String("go2rtc-pass-file", "", "file containing the go2rtc API pass (preferred over -go2rtc-pass: argv is visible in ps)")
		helperAddr     = flag.String("helper", "http://127.0.0.1:1985", "qr-login helper upstream")
		user           = flag.String("user", "imi", "internal user for the cookie MAC (not shown to users)")
		passPath       = flag.String("pass-file", "", "file containing the access password")
		secretPath     = flag.String("secret-file", "", "file containing the cookie signing secret")
		noAuth         = flag.Bool("no-auth", false, "disable password auth (loopback/app mode)")
		appToken       = flag.String("app-token", "", "require this token in the imi_app cookie or X-IMI-Token header (app mode)")
		instanceID     = flag.String("instance-id", "", "echo this id from /__imi/health so the app can tell its own gateway apart")
		enableQR       = flag.Bool("qr", false, "serve built-in QR login instead of proxying to the node helper")
		configPath     = flag.String("config", "", "go2rtc.yaml path (required with -qr; enables PTZ otherwise)")
		logDir         = flag.String("log-dir", "", "directory for qr-login.log (default: next to -config)")

		ffmpegPath        = flag.String("ffmpeg", "", "ffmpeg binary for recording (default: auto-detect)")
		recordingConfig   = flag.String("recording-config", "", "recording settings JSON path; enables /recording API when non-empty")
		recordingDir      = flag.String("recording-dir", "", "fallback recording dir (used when no share/authorized dir is provided)")
		recordingAllowAny = flag.Bool("recording-allow-any-dir", false, "allow any writable recording dir (desktop mode)")
		uiPreferencesPath = flag.String("ui-preferences-config", "", "shared UI preferences JSON path (defaults to ui-settings.json next to -config)")
	)
	var recordingCandidates stringListFlag
	flag.Var(&recordingCandidates, "recording-candidate", "extra recording directory candidate (repeatable)")
	// 限速键选择：仅在可信反向代理后才按 X-Forwarded-For 限速（见 trustProxy 注释）。
	flag.BoolVar(&trustProxy, "trust-proxy", false, "trust X-Forwarded-For/Host from a trusted reverse proxy (rate-limit + origin check)")
	flag.BoolVar(&trustForwardedHost, "trust-forwarded-host", false, "trust X-Forwarded-Host/Forwarded host for origin checks when proxied from loopback")
	flag.Parse()

	if *staticDir == "" {
		log.Fatal("-static is required")
	}
	if !*noAuth && (*passPath == "" || *secretPath == "") {
		log.Fatal("-pass-file and -secret-file are required unless -no-auth is set")
	}
	if *enableQR && *configPath == "" {
		log.Fatal("-config is required with -qr")
	}
	if _, err := os.Stat(filepath.Join(*staticDir, "index.html")); err != nil {
		log.Fatalf("static dir %s: %v", *staticDir, err)
	}

	username = *user
	passFile = *passPath
	authEnabled = !*noAuth
	if !*noAuth {
		password = readSecret(*passPath)
		if len(password) == 0 {
			log.Fatal("access password is empty")
		}
		secret = readSecret(*secretPath)
		if len(secret) == 0 {
			log.Fatal("cookie secret is empty")
		}
		cookieValue = cookieFor(username, password, secret)
	}

	if *go2rtcPassFile != "" {
		*go2rtcPass = string(readSecret(*go2rtcPassFile))
	}

	var recSvc *recordingService
	if *recordingConfig != "" {
		svc, err := newRecordingService(*recordingConfig, *recordingDir, recordingCandidates, *recordingAllowAny,
			*ffmpegPath, *go2rtcAddr, *go2rtcUser, *go2rtcPass)
		if err != nil {
			log.Fatalf("recording service: %v", err)
		}
		recSvc = svc
	}

	// 共享 UI 偏好（摄像头顺序）：有 -config 的网关自动启用，默认落在配置同目录。
	uiPrefsPath := *uiPreferencesPath
	if uiPrefsPath == "" && *configPath != "" {
		uiPrefsPath = filepath.Join(filepath.Dir(*configPath), "ui-settings.json")
	}
	var uiPrefs *uiPreferencesService
	if uiPrefsPath != "" {
		uiPrefs = newUIPreferencesService(uiPrefsPath)
	}

	go2rtcProxy := newProxy(*go2rtcAddr, *go2rtcUser, *go2rtcPass, 0)
	streamProxy := newProxy(*go2rtcAddr, *go2rtcUser, *go2rtcPass, -1)
	// 流路径里有 /api/ws：直连的跨站握手在转发前就被挡掉（wsOriginGuard）。
	streamHandler := wsOriginGuard(streamProxy)
	helperProxy := newProxy(*helperAddr, "", "", 0)
	apiRouter := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if isStreamPath(r.URL.Path) {
			streamHandler.ServeHTTP(w, r)
			return
		}
		go2rtcProxy.ServeHTTP(w, r)
	})

	static := http.FileServer(http.Dir(*staticDir))
	staticHandler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-cache")
		// 禁止目录列表：以 / 结尾且目录内没有 index.html 时返回 404（http.FileServer 默认会列目录）
		if strings.HasSuffix(r.URL.Path, "/") {
			clean := path.Clean("/" + r.URL.Path)
			if st, err := os.Stat(filepath.Join(*staticDir, filepath.FromSlash(clean), "index.html")); err != nil || st.IsDir() {
				http.NotFound(w, r)
				return
			}
		}
		static.ServeHTTP(w, r)
	})

	mux := http.NewServeMux()
	if recSvc != nil {
		recSvc.register(mux)
	}
	if uiPrefs != nil {
		uiPrefs.register(mux)
	}
	mux.HandleFunc("/__imi/health", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"ok": true, "service": "imi-gateway", "instance": *instanceID,
			// 前端据此区分「局域网带密码网关」与安卓壳的 no-auth 网关
			"auth": !*noAuth,
			// 前端据此判断是否显示录像入口
			"recording": recSvc != nil,
			// 前端据此判断是否启用服务端共享摄像头顺序
			"preferences": uiPrefs != nil,
			// 应用版本：fnOS / 浏览器没有 ?appVer 和安卓 UA，靠这里自报才能比对更新
			"version": version,
		})
	})
	mux.HandleFunc("/__imi/logout", func(w http.ResponseWriter, r *http.Request) {
		// 有副作用的操作不接受 GET（<img> 即可让用户被登出）
		if r.Method != http.MethodPost {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		http.SetCookie(w, &http.Cookie{
			Name:     cookieName,
			Value:    "",
			Path:     "/",
			HttpOnly: true,
			Secure:   isSecure(r),
			SameSite: http.SameSiteLaxMode,
			MaxAge:   -1,
		})
		http.Error(w, "已退出，重新打开页面需要输入密码", http.StatusUnauthorized)
	})
	mux.HandleFunc("/login", loginHandler)
	mux.HandleFunc("/__imi/password", passwordHandler)
	mux.Handle("/api", apiRouter)
	mux.Handle("/api/", apiRouter)

	// 诊断日志接口：不依赖 -qr/-config，任何网关模式都能返回网关日志尾部，
	// 供「复制诊断信息」定位云端设备列表 5xx（该文件不在 go2rtc 的 /api/log 里）。
	logSvc := &qrService{configPath: *configPath}
	switch {
	case *logDir != "":
		logSvc.logPath = filepath.Join(*logDir, "qr-login.log")
	case *configPath != "" && fileExists(filepath.Join(filepath.Dir(*configPath), "qr-login.log")):
		// 兼容桌面/开发部署：日志与配置同目录
		logSvc.logPath = filepath.Join(filepath.Dir(*configPath), "qr-login.log")
	}
	logSvc.registerLog(mux)

	var qr *qrService
	if *enableQR {
		qrLog := *logDir
		if qrLog == "" {
			qrLog = filepath.Dir(*configPath)
		}
		qr = newQRService(*configPath, *go2rtcAddr, *go2rtcUser, *go2rtcPass, filepath.Join(qrLog, "qr-login.log"))
		qr.register(mux)
	} else {
		mux.Handle("/qr", helperProxy)
		mux.Handle("/qr/", helperProxy)
		mux.Handle("/rooms", helperProxy)
	}

	// 云台不依赖内置扫码服务：fnOS / 代理模式下扫码由外部 helper 完成，
	// 令牌同样写在 go2rtc.yaml 里。给网关传 -config 后就能注册 /ptz 路由，
	// 否则前端探测 /ptz/spec 得到 404、方向盘不会出现（功能静默丢失）。
	if *configPath != "" {
		if qr == nil {
			qrLog := *logDir
			if qrLog == "" {
				qrLog = filepath.Dir(*configPath)
			}
			qr = newQRService(*configPath, *go2rtcAddr, *go2rtcUser, *go2rtcPass, filepath.Join(qrLog, "qr-login.log"))
		}
		qr.registerPTZ(mux)
	}
	mux.Handle("/", staticHandler)

	handler := http.Handler(mux)
	if !*noAuth {
		handler = auth(handler)
	}
	if *appToken != "" {
		handler = tokenAuth(*appToken, handler)
	}
	handler = securityHeaders(handler)

	srv := &http.Server{
		Handler:           handler,
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       5 * time.Minute,
	}

	// 先绑定端口再打日志，端口被占用时立即退出，方便 App 识别启动失败。
	// 默认用 tcp4：Go 的 Listen("tcp", "0.0.0.0:1984") 实际会绑定 IPv6 双栈
	// （[::]:1984），在拥有公网 IPv6 的 NAS 上等于把管理端口直接暴露公网；
	// 只有用户显式开启 -listen-ipv6 时才使用双栈。
	ln, err := net.Listen(listenNetwork(*listenIPv6), *listen)
	if err != nil {
		log.Fatalf("listen %s: %v", *listen, err)
	}

	stop := make(chan os.Signal, 1)
	signal.Notify(stop, syscall.SIGINT, syscall.SIGTERM)
	shutdownDone := make(chan struct{})
	go func() {
		<-stop
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = srv.Shutdown(ctx)
		close(shutdownDone)
	}()

	log.Printf("imi-gateway listening on %s (go2rtc=%s helper=%s)", *listen, *go2rtcAddr, *helperAddr)
	if err := srv.Serve(ln); err != nil && err != http.ErrServerClosed {
		log.Fatal(err)
	}
	// Serve 因 Shutdown 关闭监听而返回：等普通 HTTP 请求收尾。
	// 注意 /api/ws 这类被 hijack 的长连接不计入 Shutdown 的活跃请求，
	// 视频流会随进程退出一起结束；这里不强求等它们自然断开。
	<-shutdownDone
	if recSvc != nil {
		recSvc.close()
	}
}
