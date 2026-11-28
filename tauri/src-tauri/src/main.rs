#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod engine;
mod firewall;
mod helper;
mod paths;
mod proxy;
mod window;
mod xiaomi;
mod yaml_edit;

use std::sync::atomic::AtomicBool;
use std::sync::Arc;

use tauri::Manager;

use crate::engine::Engine;

struct ProxyUrl(String);

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            window::show_window(app);
        }))
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ))
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .setup(|app| {
            let handle = app.handle().clone();
            paths::ensure_data_dir(&handle);
            paths::migrate_legacy_port(&paths::config_path(&handle));
            let engine_port = paths::read_api_port(&paths::config_path(&handle));
            let quitting = Arc::new(AtomicBool::new(false));

            let engine = Arc::new(Engine::new(handle.clone(), engine_port, quitting));
            app.manage(engine.clone());
            let xiaomi = Arc::new(xiaomi::Xiaomi::new(
                paths::config_path(&handle),
                paths::helper_log_path(&handle),
            ));
            let helper = Arc::new(helper::Helper::new(handle.clone(), engine.clone(), xiaomi));

            let proxy_port = tauri::async_runtime::block_on(proxy::serve(
                handle.clone(), engine.clone(), helper.clone(),
            ))?;
            let url = format!(
                "http://127.0.0.1:{}/?app=1&shell=tauri&appVer={}",
                proxy_port,
                app.package_info().version
            );
            app.manage(ProxyUrl(url.clone()));
            paths::log_line(&paths::helper_log_path(&handle), &format!("proxy ready: {}", url));

            let started = tauri::async_runtime::block_on(engine.start());
            if !started {
                paths::log_line(
                    &paths::helper_log_path(&handle),
                    "engine failed to start; check go2rtc.exe and config",
                );
            }

            window::create_window(&handle, &url);
            window::create_tray(&handle, engine.clone())?;

            let watchdog = engine.clone();
            tauri::async_runtime::spawn(async move { watchdog.watchdog().await });
            firewall::ensure(&handle);
            Ok(())
        });

    builder
        .run(tauri::generate_context!())
        .expect("error while running IMI-LAN");
}

fn main() {
    // 摄像头主码流多为 H.265:让 WebView2 启用平台硬件解码(与 Electron 版 switch 等价)
    #[cfg(windows)]
    {
        let existing = std::env::var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS").unwrap_or_default();
        let flag = "--enable-features=PlatformHEVCDecoderSupport";
        if !existing.contains(flag) {
            let joined = if existing.is_empty() { flag.to_string() } else { format!("{} {}", existing, flag) };
            std::env::set_var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", joined);
        }
    }
    run()
}
