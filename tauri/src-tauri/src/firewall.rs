//! Windows 防火墙规则自检与修复(与 Electron 版 netsh 策略一致)。

use std::path::Path;
use std::process::Command;

use tauri::AppHandle;
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};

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

fn message(app: &AppHandle, text: &str) {
    app.dialog()
        .message(text)
        .title("IMI-LAN")
        .blocking_show();
}

/// 启动时自检:规则缺失/路径换过时弹一次管理员授权自动重写(与 Electron 版一致)。
/// 先记「已弹过」再弹窗:用户点「稍后」也不再重复打扰,换引擎路径才会再弹。
pub fn ensure(app: &AppHandle) {
    // 与 Electron 一致:只在打包版自检,开发版不动防火墙
    if cfg!(debug_assertions) {
        return;
    }
    let engine = crate::paths::engine_path(app);
    let engine_str = engine.to_string_lossy().to_string();
    let mut prefs = crate::prefs::load(app);
    if rule_ok(&engine) || prefs.firewall_for == engine_str {
        return;
    }
    prefs.firewall_for = engine_str;
    crate::prefs::save(app, &prefs);
    let go = app
        .dialog()
        .message("没有找到当前安装目录的防火墙规则,摄像头可能显示连接超时。修复需要一次管理员授权。")
        .title("IMI-LAN")
        .buttons(MessageDialogButtons::OkCancelCustom("立即修复".into(), "稍后".into()))
        .blocking_show();
    if !go {
        return;
    }
    if !repair(app).unwrap_or(false) {
        message(app, "防火墙规则没有写入成功,可以从托盘菜单「修复网络权限（管理员）」重试。");
    }
}

/// 托盘菜单手动修复;失败时给一次提示(与 Electron 版文案一致)。
/// UAC 会同步等待,放到阻塞线程池,避免托盘/主线程无响应。
pub fn repair_from_tray(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        if !repair(&app).unwrap_or(false) {
            message(&app, "修复失败,请以管理员身份运行程序目录下的「修复网络权限（桌面版）.bat」。");
        }
    });
}
