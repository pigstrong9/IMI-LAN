use std::sync::Arc;

use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_autostart::ManagerExt;
use tauri_plugin_shell::ShellExt;

use crate::engine::Engine;
use crate::firewall;
use crate::ProxyUrl;

pub fn create_window(app: &AppHandle, url: &str) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.show();
        let _ = win.set_focus();
        return;
    }
    let app_nav = app.clone();
    let webview_url = WebviewUrl::External(url.parse().unwrap());
    let builder = WebviewWindowBuilder::new(app, "main", webview_url)
        .title("IMI-LAN")
        .inner_size(1440.0, 900.0)
        .resizable(true)
        .visible(false)
        .on_navigation(move |target| {
            let s = target.to_string();
            if s.starts_with("http://127.0.0.1:") || s.starts_with("https://github.com/") {
                return true;
            }
            let _ = app_nav.shell().open(&s, None);
            false
        });
    match builder.build() {
        Ok(win) => {
            let app_close = app.clone();
            win.on_window_event(move |event| {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    if let Some(w) = app_close.get_webview_window("main") {
                        let _ = w.hide();
                    }
                }
            });
            let _ = win.show();
            let _ = win.set_focus();
        }
        Err(e) => eprintln!("[window] create failed: {}", e),
    };
}

pub fn show_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        if win.is_minimized().unwrap_or(false) {
            let _ = win.unminimize();
        }
        let _ = win.show();
        let _ = win.set_focus();
    } else {
        let url = app.try_state::<ProxyUrl>().map(|s| s.0.clone()).unwrap_or_default();
        create_window(app, &url);
    }
}

pub fn create_tray(app: &AppHandle, engine: Arc<Engine>) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, "open", "打开监控", true, None::<&str>)?;
    let restart = MenuItem::with_id(app, "restart", "重启引擎", true, None::<&str>)?;
    let autostart = CheckMenuItem::with_id(
        app, "autostart", "开机自启", true,
        app.autolaunch().is_enabled().unwrap_or(false), None::<&str>,
    )?;
    let firewall_item = MenuItem::with_id(app, "firewall", "修复网络权限（管理员）", true, None::<&str>)?;
    let release = CheckMenuItem::with_id(app, "release", "关窗 10 分钟后释放内存", true, true, None::<&str>)?;
    let data_dir = MenuItem::with_id(app, "datadir", "打开数据目录", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[
        &open, &restart, &autostart, &firewall_item, &release, &data_dir,
        &PredefinedMenuItem::separator(app)?, &quit,
    ])?;

    let tray_engine = engine.clone();
    TrayIconBuilder::new()
        .icon(app.default_window_icon().unwrap().clone())
        .tooltip("IMI-LAN")
        .menu(&menu)
        .on_menu_event(move |app, event| {
            match event.id().as_ref() {
                "open" => show_window(app),
                "restart" => {
                    let e = tray_engine.clone();
                    tauri::async_runtime::spawn(async move { let _ = e.restart(true).await; });
                }
                "autostart" => {
                    let enabled = app.autolaunch().is_enabled().unwrap_or(false);
                    let _ = if enabled { app.autolaunch().disable() } else { app.autolaunch().enable() };
                }
                "firewall" => { let _ = firewall::repair(app); }
                "datadir" => {
                    let path = crate::paths::data_dir(app).to_string_lossy().to_string();
                    let _ = app.shell().open(&path, None);
                }
                "release" => {}
                "quit" => {
                    tray_engine.set_quitting();
                    tray_engine.stop();
                    app.exit(0);
                }
                _ => {}
            }
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event {
                show_window(tray.app_handle());
            }
        })
        .build(app)?;
    Ok(())
}
