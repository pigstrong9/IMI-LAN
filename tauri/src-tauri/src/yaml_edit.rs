//! go2rtc.yaml 的「按块手术」编辑器。
//! 与 qr-login.js 保持一致:只改 xiaomi / xiaomi-credentials 段,保留其它配置与注释。

use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::paths::write_atomic;

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Credentials {
    pub service_token: String,
    pub ssecurity: String,
    pub c_user_id: String,
    pub pass_token: String,
}

fn is_header(line: &str, name: &str) -> bool {
    let Some(rest) = line.strip_prefix(name) else { return false };
    let rest = rest.trim_start();
    rest.starts_with(':')
        && rest[1..]
            .trim_start()
            .chars()
            .all(|c| c == '#' || c.is_whitespace())
}

fn block_range(lines: &[String], name: &str) -> Option<(usize, usize)> {
    let start = lines.iter().position(|l| is_header(l, name))?;
    let mut end = lines.len();
    for (i, line) in lines.iter().enumerate().skip(start + 1) {
        if !line.starts_with(char::is_whitespace) && !line.trim().is_empty() {
            end = i;
            break;
        }
    }
    Some((start, end))
}

fn unquote(s: &str) -> String {
    let s = s.trim();
    if s.len() >= 2 && s.starts_with('"') && s.ends_with('"') {
        s[1..s.len() - 1].to_string()
    } else {
        s.to_string()
    }
}

fn parse_flow_map(s: &str) -> Option<Value> {
    let v: Value = serde_json::from_str(s.trim()).ok()?;
    if v.is_object() { Some(v) } else { None }
}

fn json_str(s: &str) -> String {
    serde_json::to_string(s).unwrap_or_else(|_| format!("\"{}\"", s))
}

fn json_obj(map: &BTreeMap<String, String>) -> String {
    let pairs: Vec<String> = map
        .iter()
        .map(|(k, v)| format!("{}: {}", json_str(k), json_str(v)))
        .collect();
    format!("{{{}}}", pairs.join(", "))
}

fn parse_flat_entries(lines: &[String], range: (usize, usize)) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    for line in lines.iter().take(range.1).skip(range.0 + 1) {
        let t = line.trim();
        let Some((key, value)) = t.split_once(':') else { continue };
        let key = unquote(key);
        let value = value.trim();
        if value.starts_with('{') {
            continue;
        }
        if !value.is_empty() {
            out.insert(key, unquote(value));
        }
    }
    out
}

fn upsert_flat_entry(lines: &mut Vec<String>, name: &str, user: &str, value: &str) -> bool {
    let Some(range) = block_range(lines, name) else { return false };
    let mut entries = parse_flat_entries(lines, range);
    entries.insert(user.to_string(), value.to_string());
    let mut block = vec![lines[range.0].clone()];
    for (k, v) in &entries {
        block.push(format!("  {}: {}", json_str(k), json_str(v)));
    }
    lines.splice(range.0..range.1, block);
    true
}

fn insert_top_level(lines: &mut Vec<String>, name: &str, body: String) {
    let idx = lines
        .iter()
        .position(|l| l.trim_end() == "streams:")
        .unwrap_or(lines.len());
    let mut block = vec![format!("{}:", name), body];
    if idx < lines.len() {
        block.push(String::new());
    }
    lines.splice(idx..idx, block);
}

fn upsert_nested(
    lines: &mut Vec<String>,
    name: &str,
    user: &str,
    fields: &BTreeMap<String, String>,
) -> bool {
    let Some(range) = block_range(lines, name) else { return false };
    let mut entries: BTreeMap<String, BTreeMap<String, String>> = BTreeMap::new();
    for line in lines.iter().take(range.1).skip(range.0 + 1) {
        let t = line.trim();
        let Some((key, value)) = t.split_once(':') else { continue };
        if let Some(map) = parse_flow_map(value) {
            let mut m = BTreeMap::new();
            for (k, v) in map.as_object().unwrap() {
                m.insert(k.clone(), v.as_str().unwrap_or("").to_string());
            }
            entries.insert(unquote(key), m);
        }
    }
    entries.insert(user.to_string(), fields.clone());
    let mut block = vec![lines[range.0].clone()];
    for (k, v) in &entries {
        block.push(format!("  {}: {}", json_str(k), json_obj(v)));
    }
    lines.splice(range.0..range.1, block);
    true
}

fn remove_nested(lines: &mut Vec<String>, name: &str, user: &str) {
    let Some(range) = block_range(lines, name) else { return };
    let mut entries: BTreeMap<String, BTreeMap<String, String>> = BTreeMap::new();
    for line in lines.iter().take(range.1).skip(range.0 + 1) {
        let t = line.trim();
        let Some((key, value)) = t.split_once(':') else { continue };
        if unquote(key) == user {
            continue;
        }
        if let Some(map) = parse_flow_map(value) {
            let mut m = BTreeMap::new();
            for (k, v) in map.as_object().unwrap() {
                m.insert(k.clone(), v.as_str().unwrap_or("").to_string());
            }
            entries.insert(unquote(key), m);
        }
    }
    let mut block = Vec::new();
    if !entries.is_empty() {
        block.push(lines[range.0].clone());
        for (k, v) in &entries {
            block.push(format!("  {}: {}", json_str(k), json_obj(v)));
        }
    }
    lines.splice(range.0..range.1, block);
}

fn read_lines(path: &Path) -> std::io::Result<(Vec<String>, &'static str)> {
    let raw = fs::read_to_string(path)?;
    let text = raw.trim_start_matches('\u{feff}');
    let eol = if text.contains("\r\n") { "\r\n" } else { "\n" };
    Ok((text.split('\n').map(|s| s.trim_end_matches('\r').to_string()).collect(), eol))
}

/// 扫码成功后写入凭据(与 JS saveToken 等价)。
pub fn save_token(path: &Path, user: &str, cred: &Credentials) -> std::io::Result<()> {
    let (mut lines, eol) = read_lines(path)?;

    // xiaomi: {user: passToken} —— 引擎读不到完整凭据时的兜底，必须写。
    // JS saveToken 会同时写这一段，之前漏掉导致引擎 /api/xiaomi 返回空。
    if !upsert_flat_entry(&mut lines, "xiaomi", user, &cred.pass_token) {
        insert_top_level(
            &mut lines,
            "xiaomi",
            format!("  {}: {}", json_str(user), json_str(&cred.pass_token)),
        );
    }

    if !cred.service_token.is_empty() && !cred.ssecurity.is_empty() {
        let mut fields = BTreeMap::new();
        fields.insert("serviceToken".into(), cred.service_token.clone());
        fields.insert("ssecurity".into(), cred.ssecurity.clone());
        fields.insert("cUserId".into(), cred.c_user_id.clone());
        fields.insert("passToken".into(), cred.pass_token.clone());
        if !upsert_nested(&mut lines, "xiaomi-credentials", user, &fields) {
            insert_top_level(
                &mut lines,
                "xiaomi-credentials",
                format!("  {}: {}", json_str(user), json_obj(&fields)),
            );
        }
    } else {
        remove_nested(&mut lines, "xiaomi-credentials", user);
    }
    write_atomic(path, lines.join(eol).as_bytes())
}

/// 读取 xiaomi-credentials 段,键为用户 ID。
pub fn read_credentials(path: &Path) -> BTreeMap<String, Credentials> {
    let mut out = BTreeMap::new();
    let Ok((lines, _)) = read_lines(path) else { return out };
    let Some(range) = block_range(&lines, "xiaomi-credentials") else { return out };
    for line in lines.iter().take(range.1).skip(range.0 + 1) {
        let t = line.trim();
        let Some((key, value)) = t.split_once(':') else { continue };
        let Some(map) = parse_flow_map(value) else { continue };
        let get = |k: &str| map.get(k).and_then(|v| v.as_str()).unwrap_or("").to_string();
        let c = Credentials {
            service_token: get("serviceToken"),
            ssecurity: get("ssecurity"),
            c_user_id: get("cUserId"),
            pass_token: get("passToken"),
        };
        if !c.service_token.is_empty() && !c.ssecurity.is_empty() {
            out.insert(unquote(key), c);
        }
    }
    out
}

/// 读取 xiaomi: 段里的「用户 ID -> passToken」。
pub fn read_xiaomi_tokens(path: &Path) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    let Ok((lines, _)) = read_lines(path) else { return out };
    let Some(range) = block_range(&lines, "xiaomi") else { return out };
    out = parse_flat_entries(&lines, range);
    out
}

/// 把轮换后的 passToken 写回配置(写前复查,避免覆盖别的进程的新值)。
pub fn persist_refreshed_token(
    path: &Path,
    user: &str,
    config_token: &str,
    new_token: &str,
) -> bool {
    if new_token.is_empty() || new_token == config_token {
        return false;
    }
    if read_xiaomi_tokens(path).get(user).map(String::as_str) != Some(config_token) {
        return false;
    }
    let Ok((mut lines, eol)) = read_lines(path) else { return false };
    let Some(range) = block_range(&lines, "xiaomi") else { return false };
    let mut entries = parse_flat_entries(&lines, range);
    entries.insert(user.to_string(), new_token.to_string());
    let mut block = vec![lines[range.0].clone()];
    for (k, v) in &entries {
        block.push(format!("  {}: {}", json_str(k), json_str(v)));
    }
    lines.splice(range.0..range.1, block);
    write_atomic(path, lines.join(eol).as_bytes()).is_ok()
}
