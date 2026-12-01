//! 二维码登录助手(移植自 qr-login.js),作为 Tauri 后端模块常驻运行。

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use axum::http::{header, StatusCode};
use axum::response::{IntoResponse, Response};
use serde_json::{json, Value};
use tauri::AppHandle;
use tokio::sync::Mutex;

use crate::engine::Engine;
use crate::paths;
use crate::xiaomi::{self, Xiaomi};
use crate::yaml_edit::{self, Credentials};

const UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64
}

#[derive(Clone)]
pub struct Helper {
    config: PathBuf,
    log: PathBuf,
    xiaomi: Arc<Xiaomi>,
    engine: Arc<Engine>,
    session: Arc<Mutex<Option<Arc<Mutex<QRSession>>>>>,
    starting: Arc<Mutex<bool>>,
}

struct QRSession {
    sid: String,
    state: String,
    message: String,
    user: String,
    expires: u64,
    canceled: bool,
    cookies: HashMap<String, String>,
    lp: String,
    image: Vec<u8>,
}

impl QRSession {
    fn snapshot(&self) -> Value {
        json!({
            "state": self.state,
            "user": if self.state == "done" { self.user.clone() } else { xiaomi::mask(&self.user) },
            "message": self.message,
            "expiresIn": self.expires.saturating_sub(now_ms()) / 1000,
        })
    }

    async fn start(&mut self, _helper: &Helper) -> Result<String, String> {
        let dc = now_ms();
        let params = format!(
            "_qrsize=480&qs=%3Fsid%3Dxiaomiio%26_json%3Dtrue&callback=https%3A%2F%2Fsts.api.io.mi.com%2Fsts&_hasLogo=false&sid=xiaomiio&serviceParam=&_locale=zh_CN&_dc={}",
            dc
        );
        let url = format!("https://account.xiaomi.com/longPolling/loginUrl?{}", params);
        let client = xiaomi::http();
        let resp = xiaomi::request_follow(&client, &mut self.cookies, &url, UA, 6)
            .await.ok_or("获取二维码失败")?;
        let text = resp.text().await.map_err(|e| e.to_string())?;
        let ticket = xiaomi::parse_jsonp(&text).ok_or("二维码响应解析失败")?;
        if ticket.get("code").and_then(|v| v.as_i64()).unwrap_or(0) != 0 {
            return Err(format!("loginUrl code={}", ticket.get("code").and_then(|v| v.as_i64()).unwrap_or(-1)));
        }
        self.lp = ticket.get("lp").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let timeout = ticket.get("timeout").and_then(|v| v.as_u64()).unwrap_or(300);
        let qr = ticket.get("qr").and_then(|v| v.as_str()).ok_or("二维码地址缺失")?;
        let img = xiaomi::request_follow(&client, &mut self.cookies, qr, UA, 6)
            .await.ok_or("二维码图片获取失败")?;
        self.image = img.bytes().await.map_err(|e| e.to_string())?.to_vec();
        self.state = "waiting".into();
        self.expires = now_ms() + timeout * 1000;
        self.message = "等待扫码".into();
        Ok(format!("data:image/png;base64,{}", base64_encode(&self.image)))
    }
}

impl Helper {
    pub fn new(app: AppHandle, engine: Arc<Engine>, xiaomi: Arc<Xiaomi>) -> Self {
        Self {
            config: paths::config_path(&app),
            log: paths::helper_log_path(&app),
            xiaomi,
            engine,
            session: Arc::new(Mutex::new(None)),
            starting: Arc::new(Mutex::new(false)),
        }
    }

    fn log(&self, msg: &str) {
        paths::log_line(&self.log, msg);
    }

    async fn new_session(self: &Arc<Self>) -> Result<(String, String, u64), String> {
        {
            let mut starting = self.starting.lock().await;
            if *starting { return Err("另一个二维码正在生成".into()); }
            *starting = true;
        }
        let result = async {
            if let Some(old) = self.session.lock().await.take() {
                old.lock().await.canceled = true;
            }
            let mut s = QRSession {
                sid: hex_random(8),
                state: "starting".into(),
                message: String::new(),
                user: String::new(),
                expires: 0,
                canceled: false,
                cookies: HashMap::new(),
                lp: String::new(),
                image: Vec::new(),
            };
            let qr = s.start(self).await?;
            let sid = s.sid.clone();
            let expires = s.expires;
            let holder = Arc::new(Mutex::new(s));
            *self.session.lock().await = Some(holder.clone());
            // 启动轮询任务
            let helper = self.clone();
            tokio::spawn(async move {
                helper.wait_scan(holder).await;
            });
            Ok((sid, qr, expires.saturating_sub(now_ms()) / 1000))
        }.await;
        *self.starting.lock().await = false;
        result
    }

    async fn wait_scan(self: Arc<Self>, holder: Arc<Mutex<QRSession>>) {
        let deadline = { holder.lock().await.expires };
        self.log(&format!("wait_scan started, lp_empty={}, expires_in={}s",
            { holder.lock().await.lp.is_empty() }, deadline.saturating_sub(now_ms()) / 1000));
        let mut polls = 0u32;
        let mut logged_empty_lp = false;
        while now_ms() < deadline {
            let (canceled, lp) = {
                let s = holder.lock().await;
                if s.canceled { break; }
                (s.canceled, s.lp.clone())
            };
            if canceled { break; }
            if !lp.is_empty() {
                let client = xiaomi::http_long_poll();
                let mut jar = { holder.lock().await.cookies.clone() };
                let poll_result = xiaomi::request_follow_dbg(&client, &mut jar, &lp, UA, 6).await;
                if poll_result.is_err() {
                    self.log(&format!("poll error: {}", poll_result.as_ref().err().unwrap()));
                }
                if let Ok(resp) = poll_result {
                    let status = resp.status().as_u16();
                    if status == 200 {
                        if let Ok(text) = resp.text().await {
                            polls += 1;
                            let parsed = xiaomi::parse_jsonp(&text);
                            self.log(&format!("poll #{}: status={} len={} jsonp={} has_location={} has_userid={}",
                                polls, status, text.len(), parsed.is_some(),
                                text.contains("location"), text.contains("userId")));
                            if let Some(data) = parsed {
                                // JS 版用 String(data.userId) —— 厂商云端可能返回数字，as_str() 会漏掉
                                let uid = data.get("userId").and_then(|v| match v {
                                    serde_json::Value::String(s) => Some(s.clone()),
                                    serde_json::Value::Number(n) => Some(n.to_string()),
                                    _ => None,
                                });
                                let loc = data.get("location").and_then(|v| v.as_str()).map(str::to_string);
                                if let (Some(loc), Some(uid)) = (loc, uid) {
                                    {
                                        let mut s = holder.lock().await;
                                        s.cookies = jar;
                                    }
                                    self.handle_scan(holder.clone(), uid, loc).await;
                                    return;
                                }
                            }
                        }
                    } else {
                        self.log(&format!("poll: non-200 status={}", status));
                    }
                } else {
                    self.log("poll: request failed");
                }
                { holder.lock().await.cookies = jar; }
            } else {
                // lp 为空说明 loginUrl 没给出长轮询地址:只记一次,别每秒刷日志
                if !logged_empty_lp {
                    logged_empty_lp = true;
                    self.log("wait_scan: lp is empty, nothing to poll");
                }
            }
            tokio::time::sleep(Duration::from_secs(1)).await;
        }
        self.log(&format!("wait_scan ended after {} polls", polls));
        let mut s = holder.lock().await;
        if !s.canceled && s.state != "done" {
            s.state = "expired".into();
            s.message = "二维码已过期".into();
        }
    }

    async fn handle_scan(self: Arc<Self>, holder: Arc<Mutex<QRSession>>, user: String, mut loc: String) {
        {
            let mut s = holder.lock().await;
            if s.canceled { s.state = "canceled".into(); return; }
            s.user = user.clone();
            s.state = "scanned".into();
            s.message = "已扫码,请在手机上确认".into();
        }
        self.log(&format!("scanned by {}", xiaomi::mask(&user)));

        let client = xiaomi::http();
        let mut jar = { holder.lock().await.cookies.clone() };
        let mut ssecurity = String::new();
        for i in 0..12 {
            if loc.is_empty() { break; }
            match xiaomi::request_once_opt(&client, &mut jar, &loc, UA).await {
                Some(resp) => {
                    if let Some(ext) = resp.headers().get("extension-pragma").and_then(|v| v.to_str().ok()) {
                        if let Ok(v) = serde_json::from_str::<Value>(ext) {
                            if let Some(sec) = v.get("ssecurity").and_then(|v| v.as_str()) {
                                if !sec.is_empty() { ssecurity = sec.to_string(); }
                            }
                        }
                    }
                    let next = resp.headers().get("location").and_then(|v| v.to_str().ok()).map(String::from);
                    let status = resp.status().as_u16();
                    let _ = resp.bytes().await;
                    self.log(&format!("login hop {}: -> {} serviceToken={} ssecurity={}",
                        i + 1, status,
                        if xiaomi::real_cookie(&jar, "serviceToken").is_empty() { "no" } else { "ok" },
                        if ssecurity.is_empty() { "no" } else { "ok" }));
                    match next {
                        Some(n) => {
                            loc = url::Url::parse(&n)
                                .or_else(|_| url::Url::parse(&loc).and_then(|u| u.join(&n)))
                                .map(|u| u.to_string()).unwrap_or(n);
                        }
                        None => break,
                    }
                }
                None => break,
            }
        }

        let mut pass_token = xiaomi::real_cookie(&jar, "passToken");

        if !pass_token.is_empty() && ssecurity.is_empty() {
            match xiaomi::cloud_login(&user, &pass_token).await {
                Ok(auth) => {
                    if let Some(v) = auth.cookies.get("passToken") { jar.insert("passToken".into(), v.clone()); pass_token = v.clone(); }
                    for k in ["cUserId", "serviceToken"] {
                        if let Some(v) = auth.cookies.get(k) { jar.insert(k.into(), v.clone()); }
                    }
                    ssecurity = base64_encode(&auth.ssecurity);
                    self.log("credentials completed via serviceLogin");
                }
                Err(e) => self.log(&format!("serviceLogin fallback failed: {}", e)),
            }
        }

        // 必须在 serviceLogin 兜底之后才从 jar 取值：兜底会轮换 serviceToken/cUserId，
        // 提前取值会保存到中间态 token，导致云 API 签名 invalid signature。
        let service_token = xiaomi::real_cookie(&jar, "serviceToken");
        let c_user_id = xiaomi::real_cookie(&jar, "cUserId");
        self.log(&format!("credentials lengths: serviceToken={} cUserId={} ssecurity={}",
            service_token.len(), c_user_id.len(), ssecurity.len()));

        {
            let mut s = holder.lock().await;
            s.cookies = jar;
        }

        if pass_token.is_empty() {
            let mut s = holder.lock().await;
            s.state = "error".into();
            s.message = "登录成功但没拿到 passToken,请重试".into();
            return;
        }
        if holder.lock().await.canceled {
            holder.lock().await.state = "canceled".into();
            return;
        }

        let complete = !service_token.is_empty() && !ssecurity.is_empty();
        {
            let mut s = holder.lock().await;
            s.state = "restarting".into();
            s.message = "登录成功,正在重启引擎".into();
        }
        let cred = Credentials {
            service_token: service_token.clone(),
            ssecurity: ssecurity.clone(),
            c_user_id: c_user_id.clone(),
            pass_token: pass_token.clone(),
        };
        if let Err(e) = yaml_edit::save_token(&self.config, &user, &cred) {
            let mut s = holder.lock().await;
            s.state = "error".into();
            s.message = format!("写入 go2rtc.yaml 失败: {}", e);
            self.log(&format!("save token failed: {}", e));
            return;
        }
        self.xiaomi.invalidate();
        if !self.engine.restart(false).await {
            let mut s = holder.lock().await;
            s.state = "error".into();
            s.message = "token 已保存,但引擎重启失败,请重启 IMI-LAN 应用".into();
            return;
        }
        let mut s = holder.lock().await;
        s.state = "done".into();
        s.message = if complete { "登录成功".into() } else { "登录成功(云端会话不完整,已用兼容模式保存)".into() };
        self.log(&format!("token saved for {}", xiaomi::mask(&user)));
    }

    /// 处理助手路由。返回 None 表示不是助手路由。
    pub async fn handle(self: &Arc<Self>, path: &str, query: &HashMap<String, String>) -> Option<Response> {
        match path {
            "/health" => Some(json_response(StatusCode::OK, &json!({ "ok": true }))),
            "/qr/new" => match self.new_session().await {
                Ok((sid, qr, expires)) => Some(json_response(StatusCode::OK, &json!({
                    "ok": true, "sid": sid, "qr": qr, "expiresIn": expires,
                }))),
                Err(e) => {
                    self.log(&format!("qr start failed: {}", e));
                    Some(json_response(StatusCode::BAD_GATEWAY, &json!({
                        "ok": false, "error": "获取二维码失败,请检查网络后重试",
                    })))
                }
            },
            "/qr/image" => {
                let sid = query.get("sid").cloned().unwrap_or_default();
                let guard = self.session.lock().await;
                let found = match guard.as_ref() {
                    Some(s) => {
                        let s = s.lock().await;
                        if s.sid == sid && !s.image.is_empty() { Some(s.image.clone()) } else { None }
                    }
                    None => None,
                };
                match found {
                    Some(bytes) => Some((
                        StatusCode::OK,
                        [(header::CONTENT_TYPE, "image/png"),
                         (header::CACHE_CONTROL, "no-store")],
                        bytes,
                    ).into_response()),
                    None => Some(json_response(StatusCode::NOT_FOUND, &json!({ "ok": false, "error": "qr not found" }))),
                }
            }
            "/qr/status" => {
                let sid = query.get("sid").cloned().unwrap_or_default();
                let guard = self.session.lock().await;
                let snap = match guard.as_ref() {
                    Some(s) => {
                        let s = s.lock().await;
                        if s.sid == sid { s.snapshot() } else { json!({ "state": "unknown", "message": "会话不存在或已刷新" }) }
                    }
                    None => json!({ "state": "unknown", "message": "会话不存在或已刷新" }),
                };
                Some(json_response(StatusCode::OK, &snap))
            }
            "/qr/cancel" => {
                let sid = query.get("sid").cloned().unwrap_or_default();
                let guard = self.session.lock().await;
                if let Some(s) = guard.as_ref() {
                    let mut s = s.lock().await;
                    if s.sid == sid {
                        s.canceled = true;
                        if s.state != "done" {
                            s.state = "canceled".into();
                            s.message = "已取消".into();
                        }
                        self.log("qr session canceled");
                    }
                }
                Some(json_response(StatusCode::OK, &json!({ "ok": true })))
            }
            "/rooms" => {
                let user = query.get("id").cloned().unwrap_or_default();
                let region = query.get("region").cloned().unwrap_or_else(|| "cn".into());
                let force = query.get("force").map(|v| v == "1").unwrap_or(false);
                let tokens = yaml_edit::read_xiaomi_tokens(&self.config);
                let user = if user.is_empty() { tokens.keys().next().cloned().unwrap_or_default() } else { user };
                if user.is_empty() || !tokens.contains_key(&user) {
                    return Some(json_response(StatusCode::NOT_FOUND, &json!({ "ok": false, "error": "没有可用的登录令牌" })));
                }
                match self.xiaomi.rooms(&user, &region, force).await {
                    Ok(data) => Some(json_response(StatusCode::OK, &data)),
                    Err(e) => Some(json_response(StatusCode::BAD_GATEWAY, &json!({ "ok": false, "error": e }))),
                }
            }
            _ => None,
        }
    }

}

fn json_response(status: StatusCode, value: &Value) -> Response {
    let body = serde_json::to_vec(value).unwrap_or_default();
    (
        status,
        [(header::CONTENT_TYPE, "application/json; charset=utf-8"),
         (header::CACHE_CONTROL, "no-store")],
        body,
    ).into_response()
}

fn base64_encode(data: &[u8]) -> String {
    use base64::Engine as _;
    base64::engine::general_purpose::STANDARD.encode(data)
}

fn hex_random(n: usize) -> String {
    let bytes: Vec<u8> = (0..n).map(|_| rand::random()).collect();
    bytes.iter().map(|b| format!("{:02x}", b)).collect()
}
