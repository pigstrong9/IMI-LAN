//! 用户偏好(prefs.json),与 Electron 版 prefs.json 字段保持一致:
//! - releaseWindow:关窗 10 分钟后销毁窗口释放内存(缺省 = 开)
//! - firewallFor:已就防火墙规则弹过授权的引擎路径(每个引擎路径只弹一次)

use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::paths;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Prefs {
    #[serde(default = "default_true", rename = "releaseWindow")]
    pub release_window: bool,
    #[serde(default, rename = "firewallFor")]
    pub firewall_for: String,
}

fn default_true() -> bool {
    true
}

impl Default for Prefs {
    fn default() -> Self {
        Self { release_window: true, firewall_for: String::new() }
    }
}

pub fn path_for(app: &tauri::AppHandle) -> std::path::PathBuf {
    paths::data_dir(app).join("prefs.json")
}

pub fn load(app: &tauri::AppHandle) -> Prefs {
    match std::fs::read_to_string(path_for(app)) {
        Ok(text) => serde_json::from_str(&text).unwrap_or_default(),
        Err(_) => Prefs::default(),
    }
}

pub fn save(app: &tauri::AppHandle, prefs: &Prefs) {
    if let Ok(text) = serde_json::to_string(prefs) {
        if let Err(e) = write_pref(&path_for(app), &text) {
            // 写失败时 firewall_for 不会被记住,下次启动会重复弹 UAC;
            // 至少把原因留在日志里,便于用户反馈。
            paths::log_line(
                &paths::helper_log_path(app),
                &format!("save prefs failed: {}", e),
            );
        }
    }
}

fn write_pref(path: &Path, text: &str) -> std::io::Result<()> {
    std::fs::write(path, text)
}
