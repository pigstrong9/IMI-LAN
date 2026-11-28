//! Windows 防火墙规则自检与修复(与 Electron 版 netsh 策略一致)。

use std::path::Path;
use std::process::Command;

use tauri::AppHandle;

const RULE: &str = "IMI LAN go2rtc app";

pub fn rule_ok(engine: &Path) -> bool {
    #[cfg(not(windows))]
    { let _ = engine; return true; }
    #[cfg(windows)]
    {
        let out = Command::new("netsh")
            .args(["advfirewall", "firewall", "show", "rule",
                   &format!("name={}", RULE), "verbose"])
            .output();
        match out {
            Ok(o) => {
                let text = String::from_utf8_lossy(&o.stdout).to_lowercase();
                text.contains(&engine.to_string_lossy().to_lowercase())
            }
            Err(_) => false,
        }
    }
}

pub fn repair(app: &AppHandle) -> std::io::Result<bool> {
    #[cfg(not(windows))]
    { let _ = app; return Ok(true); }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        let engine = crate::paths::engine_path(app);
        let bat = crate::paths::data_dir(app).join("fix-firewall.bat");
        let text = [
            "@echo off".to_string(),
            format!("netsh advfirewall firewall delete rule name=\"{}\" >nul 2>&1", RULE),
            format!("netsh advfirewall firewall add rule name=\"{}\" dir=in action=allow program=\"{}\" enable=yes profile=any remoteip=localsubnet", RULE, engine.display()),
        ].join("\r\n");
        std::fs::write(&bat, text)?;
        let ps = format!(
            "Start-Process -FilePath '{}' -Verb RunAs -Wait -WindowStyle Hidden",
            bat.to_string_lossy().replace('\'', "''")
        );
        let _ = Command::new("powershell")
            .args(["-NoProfile", "-Command", &ps])
            .creation_flags(CREATE_NO_WINDOW)
            .output();
        Ok(rule_ok(&engine))
    }
}

/// 启动时自检:规则缺失时记录日志,由托盘菜单或设置页引导修复。
pub fn ensure(app: &AppHandle) {
    let engine = crate::paths::engine_path(app);
    if !rule_ok(&engine) {
        crate::paths::log_line(
            &crate::paths::helper_log_path(app),
            "firewall rule missing or stale; use tray menu to repair",
        );
    }
}
