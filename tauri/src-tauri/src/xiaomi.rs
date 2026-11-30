//! 小米云端协议:登录、请求签名、房间/设备查询。
//! 逐段对照 qr-login.js 实现(含 RC4 1024 字节丢弃与风控规避顺序)。

use std::collections::HashMap;
use std::error::Error as _;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use rand::Rng;
use reqwest::redirect::Policy;
use serde_json::{json, Value};
use sha1::Sha1;
use sha2::{Digest, Sha256};
use tokio::sync::Mutex;
use url::form_urlencoded;

use crate::{paths, yaml_edit};

const UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const ROOMS_TTL_MS: u64 = 10 * 60 * 1000;
const AUTH_TTL_MS: u64 = 10 * 60 * 1000;
const ROOMS_FAIL_MS: u64 = 3 * 60 * 1000;

fn b64(data: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(data)
}

fn b64_decode(s: &str) -> Option<Vec<u8>> {
    base64::engine::general_purpose::STANDARD.decode(s.trim()).ok()
}

pub fn mask(uid: &str) -> String {
    let chars: Vec<char> = uid.chars().collect();
    if chars.len() > 4 {
        format!("{}****{}", chars[0], chars[chars.len() - 1])
    } else {
        "****".into()
    }
}

/// go2rtc 兼容的 RC4:丢弃前 1024 字节。
fn rc4(key: &[u8], input: &[u8]) -> Vec<u8> {
    let mut s: Vec<u8> = (0..=255).collect();
    let mut j = 0usize;
    for i in 0..256 {
        j = (j + s[i] as usize + key[i % key.len()] as usize) & 255;
        s.swap(i, j);
    }
    let mut i = 0usize;
    j = 0;
    let mut next = || {
        i = (i + 1) & 255;
        j = (j + s[i] as usize) & 255;
        s.swap(i, j);
        s[(s[i] as usize + s[j] as usize) & 255]
    };
    for _ in 0..1024 { let _ = next(); }
    input.iter().map(|b| b ^ next()).collect()
}

fn signed_nonce(ssecurity: &[u8], nonce: &[u8]) -> Vec<u8> {
    let mut h = Sha256::new();
    h.update(ssecurity);
    h.update(nonce);
    h.finalize().to_vec()
}

fn signature(data: &str, rc4_hash: Option<&str>, signed: &[u8], path: &str) -> String {
    let mut text = format!("POST&{}&data={}", path, data);
    if let Some(h) = rc4_hash {
        text.push_str(&format!("&rc4_hash__={}", h));
    }
    text.push('&');
    text.push_str(&b64(signed));
    let digest = Sha1::digest(text.as_bytes());
    b64(&digest)
}

pub(crate) fn parse_jsonp(text: &str) -> Option<Value> {
    let body = match text.find("&&&START&&&") {
        Some(i) => &text[i + 11..],
        None => text,
    };
    serde_json::from_str(body.trim()).ok()
}

#[derive(Clone, Debug)]
pub struct Auth {
    pub cookies: HashMap<String, String>,
    pub ssecurity: Vec<u8>,
}

impl Auth {
    fn cookie(&self, key: &str) -> &str {
        self.cookies.get(key).map(String::as_str).unwrap_or("")
    }
}

pub(crate) fn http() -> reqwest::Client {
    reqwest::Client::builder()
        .redirect(Policy::none())
        .timeout(Duration::from_secs(20))
        .build()
        .expect("reqwest client")
}

/// 米家长轮询:服务端会挂起 30 秒以上才返回,必须比它更长的超时,
/// 否则每次都在收到扫码结果前 TimedOut,还会因频繁重连触发 403。
pub(crate) fn http_long_poll() -> reqwest::Client {
    reqwest::Client::builder()
        .redirect(Policy::none())
        .timeout(Duration::from_secs(75))
        .build()
        .expect("reqwest long-poll client")
}

fn app_ua() -> String {
    let mut rng = rand::rng();
    let lower: Vec<u8> = (0..18).map(|_| b'a' + rng.random_range(0..26)).collect();
    let upper: Vec<u8> = (0..13).map(|_| b'A' + rng.random_range(0..5)).collect();
    format!(
        "{}-{} APP/com.xiaomi.mihome APPV/10.5.201",
        String::from_utf8_lossy(&lower),
        String::from_utf8_lossy(&upper)
    )
}

fn store_cookies(jar: &mut HashMap<String, String>, resp: &reqwest::Response) {
    for value in resp.headers().get_all("set-cookie").iter() {
        let Ok(s) = value.to_str() else { continue };
        let pair = s.split(';').next().unwrap_or("");
        let Some((name, val)) = pair.split_once('=') else { continue };
        let val = val.trim();
        if val.eq_ignore_ascii_case("EXPIRED") {
            jar.remove(name.trim());
        } else {
            jar.insert(name.trim().to_string(), val.to_string());
        }
    }
}

pub(crate) fn real_cookie(jar: &HashMap<String, String>, name: &str) -> String {
    match jar.get(name) {
        Some(v) if !v.is_empty() && !v.eq_ignore_ascii_case("EXPIRED") => v.clone(),
        _ => String::new(),
    }
}

pub(crate) async fn request_once(
    client: &reqwest::Client,
    jar: &mut HashMap<String, String>,
    url: &str,
    ua: &str,
) -> Result<reqwest::Response, String> {
    let mut req = client.get(url).header("User-Agent", ua).header("Accept-Language", "zh-CN,zh;q=0.9");
    let cookie = jar.iter().map(|(k, v)| format!("{}={}", k, v)).collect::<Vec<_>>().join("; ");
    if !cookie.is_empty() {
        req = req.header("Cookie", cookie);
    }
    let resp = req.send().await.map_err(|e| format!("send failed: {} (cause: {:?})", e, e.source()))?;
    store_cookies(jar, &resp);
    Ok(resp)
}

pub(crate) async fn request_once_opt(
    client: &reqwest::Client,
    jar: &mut HashMap<String, String>,
    url: &str,
    ua: &str,
) -> Option<reqwest::Response> {
    request_once(client, jar, url, ua).await.ok()
}

pub(crate) async fn request_follow(
    client: &reqwest::Client,
    jar: &mut HashMap<String, String>,
    url: &str,
    ua: &str,
    max: usize,
) -> Option<reqwest::Response> {
    request_follow_dbg(client, jar, url, ua, max).await.ok()
}

/// 带错误详情的版本，供诊断使用。
pub(crate) async fn request_follow_dbg(
    client: &reqwest::Client,
    jar: &mut HashMap<String, String>,
    url: &str,
    ua: &str,
    max: usize,
) -> Result<reqwest::Response, String> {
    let mut current = url.to_string();
    for i in 0..max {
        let resp = request_once(client, jar, &current, ua)
            .await
            .map_err(|e| format!("hop {} request: {}", i, e))?;
        let status = resp.status().as_u16();
        if (300..400).contains(&status) {
            let next = resp.headers().get("location").and_then(|v| v.to_str().ok())
                .ok_or_else(|| format!("hop {} redirect without Location", i))?.to_string();
            current = url::Url::parse(&next)
                .or_else(|_| url::Url::parse(&current).and_then(|u| u.join(&next)))
                .map(|u| u.to_string())
                .unwrap_or(next);
            continue;
        }
        return Ok(resp);
    }
    Err(format!("too many redirects (>{})", max))
}

fn cloud_host(region: &str) -> &'static str {
    match region {
        "de" => "https://de.api.io.mi.com/app",
        "i2" => "https://i2.api.io.mi.com/app",
        "ru" => "https://ru.api.io.mi.com/app",
        "sg" => "https://sg.api.io.mi.com/app",
        "us" => "https://us.api.io.mi.com/app",
        _ => "https://api.io.mi.com/app",
    }
}

async fn cloud_request(auth: &Auth, region: &str, api_path: &str, body: Value) -> Result<Value, String> {
    let client = http();
    let mut nonce = [0u8; 12];
    rand::rng().fill(&mut nonce[..]);
    let minutes = (SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs() / 60) as u32;
    nonce[8..12].copy_from_slice(&minutes.to_be_bytes());
    let signed = signed_nonce(&auth.ssecurity, &nonce);
    let data = serde_json::to_string(&body).map_err(|e| e.to_string())?;
    let rc4_hash = signature(&data, None, &signed, api_path);
    let enc_data = b64(&rc4(&signed, data.as_bytes()));
    let enc_hash = b64(&rc4(&signed, rc4_hash.as_bytes()));
    let sig = signature(&enc_data, Some(&enc_hash), &signed, api_path);

    let form = form_urlencoded::Serializer::new(String::new())
        .append_pair("data", &enc_data)
        .append_pair("rc4_hash__", &enc_hash)
        .append_pair("signature", &sig)
        .append_pair("_nonce", &b64(&nonce))
        .finish();

    let cookie = ["userId", "cUserId", "serviceToken"]
        .iter()
        .map(|k| format!("{}={}", k, auth.cookie(k)))
        .collect::<Vec<_>>().join("; ");
    let resp = client
        .post(format!("{}{}", cloud_host(region), api_path))
        .header("User-Agent", app_ua())
        .header("Content-Type", "application/x-www-form-urlencoded")
        .header("Cookie", cookie)
        .body(form)
        .send()
        .await
        .map_err(|e| format!("小米云端请求失败: {}", e))?;
    let status = resp.status().as_u16();
    if !(200..300).contains(&status) {
        return Err(format!("小米云端 HTTP {}", status));
    }
    let text = resp.text().await.map_err(|e| e.to_string())?;
    let raw = b64_decode(text.trim()).ok_or("云端响应不是 base64")?;
    let plain = String::from_utf8(rc4(&signed, &raw)).map_err(|e| e.to_string())?;
    let data: Value = serde_json::from_str(&plain).map_err(|e| e.to_string())?;
    let code = data.get("code").and_then(|v| v.as_i64()).unwrap_or(-1);
    if code != 0 {
        return Err(data.get("message").and_then(|v| v.as_str()).unwrap_or("").to_string()
            .pipe(|m| if m.is_empty() { format!("小米云端错误 {}", code) } else { m }));
    }
    Ok(data.get("result").cloned().unwrap_or(Value::Null))
}

trait Pipe: Sized {
    fn pipe<T>(self, f: impl FnOnce(Self) -> T) -> T { f(self) }
}
impl<T> Pipe for T {}

pub(crate) async fn cloud_login(user: &str, token: &str) -> Result<Auth, String> {
    let client = http();
    let mut jar = HashMap::new();
    jar.insert("userId".into(), user.to_string());
    jar.insert("passToken".into(), token.to_string());
    let url = "https://account.xiaomi.com/pass/serviceLogin?_json=true&sid=xiaomiio";
    let resp = request_follow(&client, &mut jar, url, UA, 6).await.ok_or("登录请求失败")?;
    let text = resp.text().await.map_err(|e| e.to_string())?;
    let data = parse_jsonp(&text).ok_or("登录响应解析失败")?;
    let code = data.get("code").and_then(|v| v.as_i64()).unwrap_or(0);
    if code == 70016 {
        return Err("小米账号需要验证,请稍后重试或重新扫码".into());
    }
    let location = data.get("location").and_then(|v| v.as_str()).ok_or("登录令牌已失效,请重新扫码")?.to_string();
    let ssec = data.get("ssecurity").and_then(|v| v.as_str()).ok_or("小米云端未返回 ssecurity")?;
    let ssecurity = b64_decode(ssec).ok_or("ssecurity 解码失败")?;
    let _ = request_follow(&client, &mut jar, &location, UA, 6).await;
    for key in ["userId", "cUserId", "serviceToken"] {
        if real_cookie(&jar, key).is_empty() {
            return Err("小米云端登录不完整".into());
        }
    }
    Ok(Auth { cookies: jar, ssecurity })
}

fn auth_from_credentials(config: &Path, user: &str) -> Option<Auth> {
    let creds = yaml_edit::read_credentials(config);
    let c = creds.get(user)?;
    let ssecurity = b64_decode(&c.ssecurity)?;
    if ssecurity.is_empty() || c.service_token.is_empty() {
        return None;
    }
    let mut cookies = HashMap::new();
    cookies.insert("userId".into(), user.to_string());
    if !c.c_user_id.is_empty() {
        cookies.insert("cUserId".into(), c.c_user_id.clone());
    }
    cookies.insert("serviceToken".into(), c.service_token.clone());
    Some(Auth { cookies, ssecurity })
}

struct Cache {
    key: String,
    at: Instant,
    auth: Option<Auth>,
    token: String,
}

pub struct Xiaomi {
    config: std::path::PathBuf,
    log: std::path::PathBuf,
    login_lock: Mutex<()>,
    auth_cache: Mutex<Cache>,
    rooms_cache: Mutex<Option<(String, Instant, Value)>>,
    rooms_fail: Mutex<Option<(String, Instant, String)>>,
    last_log: AtomicU64,
}

impl Xiaomi {
    pub fn new(config: std::path::PathBuf, log: std::path::PathBuf) -> Self {
        Self {
            config,
            log,
            login_lock: Mutex::new(()),
            auth_cache: Mutex::new(Cache { key: String::new(), at: Instant::now(), auth: None, token: String::new() }),
            rooms_cache: Mutex::new(None),
            rooms_fail: Mutex::new(None),
            last_log: AtomicU64::new(0),
        }
    }

    fn log(&self, msg: &str) {
        let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs();
        self.last_log.store(now, Ordering::Relaxed);
        paths::log_line(&self.log, msg);
    }

    async fn get_auth(&self, user: &str, token: &str, force: bool) -> Result<(Auth, String), String> {
        let _guard = self.login_lock.lock().await;
        {
            let cache = self.auth_cache.lock().await;
            if !force && cache.key == user && cache.auth.is_some() && cache.at.elapsed().as_millis() < AUTH_TTL_MS as u128 {
                return Ok((cache.auth.clone().unwrap(), cache.token.clone()));
            }
        }
        if let Some(auth) = auth_from_credentials(&self.config, user) {
            let config_token = yaml_edit::read_xiaomi_tokens(&self.config)
                .get(user).cloned().unwrap_or_else(|| token.to_string());
            *self.auth_cache.lock().await = Cache {
                key: user.to_string(), at: Instant::now(), auth: Some(auth.clone()), token: config_token.clone(),
            };
            return Ok((auth, config_token));
        }
        let auth = cloud_login(user, token).await?;
        *self.auth_cache.lock().await = Cache {
            key: user.to_string(), at: Instant::now(), auth: Some(auth.clone()), token: token.to_string(),
        };
        Ok((auth, token.to_string()))
    }

    pub async fn rooms(&self, user: &str, region: &str, force: bool) -> Result<Value, String> {
        let key = format!("{}|{}", user, region);
        {
            let cache = self.rooms_cache.lock().await;
            if let Some((k, at, data)) = cache.as_ref() {
                if !force && k == &key && at.elapsed().as_millis() < ROOMS_TTL_MS as u128 {
                    return Ok(data.clone());
                }
            }
        }
        {
            let fail = self.rooms_fail.lock().await;
            if let Some((k, at, msg)) = fail.as_ref() {
                if !force && k == &key && at.elapsed().as_millis() < ROOMS_FAIL_MS as u128 {
                    return Err(msg.clone());
                }
            }
        }

        let tokens = yaml_edit::read_xiaomi_tokens(&self.config);
        let token = tokens.get(user).cloned().ok_or("没有可用的登录令牌")?;
        let direct = auth_from_credentials(&self.config, user).is_some();
        let (mut auth, _auth_token) = self.get_auth(user, &token, false).await?;
        if yaml_edit::persist_refreshed_token(&self.config, user, &token, auth.cookie("passToken")) {
            self.log(&format!("token refreshed for {}", mask(user)));
        }

        let home_body = json!({ "limit": 150, "fetch_share": true, "fetch_share_dev": true, "plat_form": 0, "app_ver": 9 });
        let home = match cloud_request(&auth, region, "/v2/homeroom/gethome", home_body).await {
            Ok(v) => v,
            Err(e) => {
                // 401/426 都是 serviceToken 失效:小米对过期 token 返回 426 SERVICETOKEN_EXPIRED
                if !e.contains("HTTP 401") && !e.contains("HTTP 426") { return Err(self.fail(&key, &e)); }
                if direct {
                    // 有完整凭据:用 passToken 自动续期一次,续不上才要求重扫
                    match self.refresh_direct(user, &token).await {
                        Ok(a) => auth = a,
                        Err(e) => {
                            // 续期失败原因要留日志;屏幕上仍然只给可操作的一句话。
                            self.log(&format!("refresh_direct failed for {}: {}", mask(user), e));
                            return Err(self.fail(&key, "登录已失效,请重新扫码"));
                        }
                    }
                } else {
                    let (a, t) = self.get_auth(user, &token, true).await?;
                    auth = a;
                    if yaml_edit::persist_refreshed_token(&self.config, user, &token, auth.cookie("passToken")) {
                        self.log(&format!("token refreshed for {}", mask(user)));
                    }
                    let _ = t;
                }
                cloud_request(&auth, region, "/v2/homeroom/gethome", json!({ "limit": 150, "fetch_share": true, "fetch_share_dev": true, "plat_form": 0, "app_ver": 9 }))
                    .await.map_err(|e| self.fail(&key, &e))?
            }
        };

        let mut room_of: HashMap<String, String> = HashMap::new();
        let mut dids: Vec<String> = Vec::new();
        let mut homes: Vec<Value> = Vec::new();
        if let Some(l) = home.get("homelist").and_then(|v| v.as_array()) { homes.extend(l.iter().cloned()); }
        if let Some(l) = home.get("share_home_list").and_then(|v| v.as_array()) { homes.extend(l.iter().cloned()); }
        for h in &homes {
            if let Some(rooms) = h.get("roomlist").and_then(|v| v.as_array()) {
                for room in rooms {
                    let name = room.get("name").and_then(|v| v.as_str()).unwrap_or("未分配房间");
                    if let Some(list) = room.get("dids").and_then(|v| v.as_array()) {
                        for did in list.iter().filter_map(|v| v.as_str()) {
                            room_of.entry(did.to_string()).or_insert_with(|| name.to_string());
                            if !dids.iter().any(|d| d == did) { dids.push(did.to_string()); }
                        }
                    }
                }
            }
        }

        let devices_result = cloud_request(
            &auth, region, "/v2/home/device_list_page",
            json!({ "limit": 200, "get_split_device": true, "get_third_device": true, "dids": dids }),
        ).await.map_err(|e| self.fail(&key, &e))?;

        let mut devices: Vec<Value> = Vec::new();
        if let Some(list) = devices_result.get("list").and_then(|v| v.as_array()) {
            for d in list {
                let model = d.get("model").and_then(|v| v.as_str()).unwrap_or("");
                if !(model.to_ascii_lowercase().contains(".camera.")
                    || model.to_ascii_lowercase().contains(".cateye.")
                    || model.to_ascii_lowercase().contains(".feeder.")) { continue; }
                let did = d.get("did").and_then(|v| v.as_str()).unwrap_or("");
                if did.is_empty() { continue; }
                let online = d.get("isOnline").or_else(|| d.get("online"))
                    .and_then(|v| v.as_bool()).unwrap_or(false);
                devices.push(json!({
                    "did": did,
                    "name": d.get("name").and_then(|v| v.as_str()).unwrap_or(""),
                    "room": room_of.get(did).cloned().unwrap_or_else(|| "未分配房间".into()),
                    "online": online,
                }));
            }
        }

        let mut room_map: Vec<Value> = Vec::new();
        for dev in &devices {
            let name = dev.get("room").and_then(|v| v.as_str()).unwrap_or("");
            if let Some(r) = room_map.iter_mut().find(|r| r.get("name").and_then(|v| v.as_str()) == Some(name)) {
                let total = r.get("total").and_then(|v| v.as_u64()).unwrap_or(0) + 1;
                let online = r.get("online").and_then(|v| v.as_u64()).unwrap_or(0)
                    + if dev.get("online").and_then(|v| v.as_bool()).unwrap_or(false) { 1 } else { 0 };
                r["total"] = json!(total);
                r["online"] = json!(online);
            } else {
                room_map.push(json!({
                    "name": name,
                    "online": if dev.get("online").and_then(|v| v.as_bool()).unwrap_or(false) { 1 } else { 0 },
                    "total": 1,
                }));
            }
        }
        room_map.sort_by(|a, b| {
            let an = a.get("name").and_then(|v| v.as_str()).unwrap_or("");
            let bn = b.get("name").and_then(|v| v.as_str()).unwrap_or("");
            if an == "未分配房间" { return std::cmp::Ordering::Greater; }
            if bn == "未分配房间" { return std::cmp::Ordering::Less; }
            an.cmp(bn)
        });

        let online = devices.iter().filter(|d| d.get("online").and_then(|v| v.as_bool()).unwrap_or(false)).count();
        let data = json!({
            "ok": true,
            "rooms": room_map,
            "devices": devices.iter().map(|d| json!({
                "did": d.get("did"),
                "name": d.get("name"),
                "room": d.get("room"),
                "online": d.get("online"),
            })).collect::<Vec<_>>(),
            "total": { "online": online, "total": devices.len() },
            "updatedAt": SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64,
        });
        *self.rooms_cache.lock().await = Some((key, Instant::now(), data.clone()));
        *self.rooms_fail.lock().await = None;
        Ok(data)
    }

    /// serviceToken 过期(HTTP 401/426 SERVICETOKEN_EXPIRED)时用 passToken
    /// 走一次 serviceLogin 自动续期,并把轮换后的凭据写回配置。
    /// 与扫码路径的 serviceLogin 兜底是同一个调用,每次失败只试一次,
    /// 之后按 rooms_fail 的 3 分钟退避,不会反复打风控。
    async fn refresh_direct(&self, user: &str, token: &str) -> Result<Auth, String> {
        // 与 get_auth 共用同一把锁:rooms() 并发命中 401 时,不能同时发两次
        // serviceLogin,否则两次续期会互相作废 token 并触发 70016 风控。
        let _guard = self.login_lock.lock().await;
        let creds = yaml_edit::read_credentials(&self.config);
        let c = creds.get(user).ok_or("配置里没有该账号的凭据")?;
        let auth = cloud_login(user, &c.pass_token).await?;
        yaml_edit::save_token(
            &self.config,
            user,
            &yaml_edit::Credentials {
                service_token: auth.cookie("serviceToken").to_string(),
                ssecurity: b64(&auth.ssecurity),
                c_user_id: auth.cookie("cUserId").to_string(),
                pass_token: c.pass_token.clone(),
            },
        )
        .map_err(|e| format!("写入配置失败: {}", e))?;
        *self.auth_cache.lock().await = Cache {
            key: user.to_string(),
            at: Instant::now(),
            auth: Some(auth.clone()),
            token: token.to_string(),
        };
        self.log(&format!("serviceToken refreshed via passToken for {}", mask(user)));
        Ok(auth)
    }

    fn fail(&self, key: &str, msg: &str) -> String {
        // 同步记录失败时间(锁争用可忽略:这里用 std 时间配合 Mutex)
        let now = Instant::now();
        if let Ok(mut f) = self.rooms_fail.try_lock() {
            *f = Some((key.to_string(), now, msg.to_string()));
        }
        msg.to_string()
    }

    /// 扫码登录成功后清空缓存(与 JS saveToken 后的处理一致)。
    pub fn invalidate(&self) {
        if let Ok(mut c) = self.rooms_cache.try_lock() { *c = None; }
        if let Ok(mut c) = self.auth_cache.try_lock() { c.key.clear(); c.auth = None; }
        if let Ok(mut f) = self.rooms_fail.try_lock() { *f = None; }
    }
}
