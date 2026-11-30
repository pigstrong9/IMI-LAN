#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod engine;
mod firewall;
mod helper;
mod paths;
mod prefs;
mod proxy;
mod window;
mod xiaomi;
mod yaml_edit;

use std::sync::atomic::AtomicBool;
use std::sync::Arc;

use tauri::Manager;
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_window_state::StateFlags;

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
        // 只保留位置/大小/最大化/全屏:VISIBLE 由代码控制,DECORATIONS 固定无边框
        .plugin(tauri_plugin_window_state::Builder::default()
            .with_state_flags(
                StateFlags::SIZE | StateFlags::POSITION | StateFlags::MAXIMIZED | StateFlags::FULLSCREEN,
            )
            .build())
        .invoke_handler(tauri::generate_handler![
            window::win_minimize,
            window::win_toggle_maximize,
            window::win_close,
            window::win_is_maximized,
            window::win_drag,
        ])
        .setup(|app| {
            let handle = app.handle().clone();
            paths::ensure_data_dir(&handle);
            paths::migrate_legacy_port(&paths::config_path(&handle));
            let engine_port = paths::read_api_port(&paths::config_path(&handle));
            let quitting = Arc::new(AtomicBool::new(false));

            let engine = Arc::new(Engine::new(handle.clone(), engine_port, quitting));
            app.manage(engine.clone());
            app.manage(window::ReleaseState::default());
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
                // 与 Electron 一致:引擎起不来弹窗退出,不留一个白屏窗口
                let msg = if paths::engine_path(&handle).exists() {
                    "引擎启动失败,请检查 go2rtc 配置后重试。"
                } else {
                    "找不到 go2rtc 引擎,应用安装不完整,请重新下载安装包。"
                };
                handle.dialog().message(msg).title("IMI-LAN").blocking_show();
                handle.exit(1);
                return Ok(());
            }

            window::create_window(&handle, &url);
            window::create_tray(&handle, engine.clone())?;

            let watchdog = engine.clone();
            tauri::async_runtime::spawn(async move { watchdog.watchdog().await });
            // 防火墙自检会弹 UAC 并同步等待授权，不能放在 setup 主线程上
            let fw = handle.clone();
            tauri::async_runtime::spawn_blocking(move || firewall::ensure(&fw));
            Ok(())
        });

    let app = builder
        .build(tauri::generate_context!())
        .expect("error while building IMI-LAN");
    app.run(|app, event| {
        // 任何退出路径(托盘退出 / 系统关机 / 单实例退出)都把引擎带走,
        // 对齐 Electron 的 before-quit。此前只有托盘退出会杀引擎,
        // go2rtc 经常残留占用 19840,下次启动只能以「外部引擎」模式苟活。
        if let tauri::RunEvent::Exit = event {
            if let Some(engine) = app.try_state::<Arc<Engine>>() {
                engine.stop();
            }
        }
    });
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
