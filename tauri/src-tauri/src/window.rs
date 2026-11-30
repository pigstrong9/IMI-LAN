use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tauri::menu::{CheckMenuItem, IsMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_autostart::ManagerExt;
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_shell::ShellExt;
use tauri_plugin_window_state::{AppHandleExt, StateFlags};

use crate::engine::Engine;
use crate::firewall;
use crate::ProxyUrl;

/// 注入到页面的窗口桥:网页已有 IMIWin 协议(Electron preload 实现),
/// 这里用 Tauri 命令实现同一套接口,前端代码无需改动。
/// 拖拽走 mousedown + start_dragging,等价于 Electron 的 -webkit-app-region: drag。
const WINDOW_BRIDGE_JS: &str = r#"
(function () {
  if (window.IMIWin) return;
  var inv = function (cmd) { return window.__TAURI__.core.invoke(cmd, {}); };
  window.IMIWin = {
    minimize: function () { return inv('win_minimize'); },
    maximize: function () { return inv('win_toggle_maximize'); },
    close: function () { return inv('win_close'); },
    isMaximized: function () { return inv('win_is_maximized'); },
    onMaximized: function (cb) {
      var un = null;
      window.__TAURI__.event.listen('win:maximized', function (e) { cb(!!e.payload); })
        .then(function (f) { un = f; });
      return function () { if (un) un(); };
    },
  };
  document.addEventListener('mousedown', function (e) {
    if (e.button !== 0 || !window.__TAURI__) return;
    var t = e.target;
    if (!t || !t.closest || !t.closest('.appbar')) return;
    if (t.closest('button, select, input, a, .layout-menu, .win-controls')) return;
    inv('win_drag');
  });
})();
"#;

// ---------- 窗口控制命令(页面经 IMIWin 桥调用) ----------

#[tauri::command]
pub fn win_minimize(window: tauri::WebviewWindow) {
    let _ = window.minimize();
}

#[tauri::command]
pub fn win_toggle_maximize(window: tauri::WebviewWindow) {
    if window.is_maximized().unwrap_or(false) {
        let _ = window.unmaximize();
    } else {
        let _ = window.maximize();
    }
}

#[tauri::command]
pub fn win_close(window: tauri::WebviewWindow) {
    let _ = window.close();
}

#[tauri::command]
pub fn win_is_maximized(window: tauri::WebviewWindow) -> bool {
    window.is_maximized().unwrap_or(false)
}

#[tauri::command]
pub fn win_drag(window: tauri::WebviewWindow) {
    let _ = window.start_dragging();
}

// ---------- 关窗闲置释放内存(对齐 Electron 版) ----------

/// 关窗后闲置一段时间直接销毁窗口:WebView2 的解码帧池和渲染内存只有
/// 重建窗口才彻底归还。再开窗口会重建(重新加载页面、重连摄像头)。
const IDLE_RELEASE_MS: u64 = 10 * 60 * 1000;

#[derive(Default)]
pub struct ReleaseState(Mutex<Option<tauri::async_runtime::JoinHandle<()>>>);

pub fn cancel_release(app: &AppHandle) {
    if let Some(st) = app.try_state::<ReleaseState>() {
        if let Ok(mut g) = st.0.lock() {
            if let Some(h) = g.take() {
                h.abort();
            }
        }
    }
}

pub fn schedule_release(app: &AppHandle) {
    let prefs = crate::prefs::load(app);
    if !prefs.release_window {
        return;
    }
    cancel_release(app);
    let Some(st) = app.try_state::<ReleaseState>() else { return };
    let app2 = app.clone();
    let handle = tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(IDLE_RELEASE_MS)).await;
        if let Some(win) = app2.get_webview_window("main") {
            if win.is_visible().unwrap_or(false) {
                return;
            }
            // 销毁前先落一次窗口状态;flags 必须和 main.rs 注册的保持一致,
            // 否则会写进恢复端不认的字段(如 VISIBLE),语义一变就是隐形窗口。
            let _ = app2.save_window_state(
                StateFlags::SIZE | StateFlags::POSITION | StateFlags::MAXIMIZED | StateFlags::FULLSCREEN,
            );
            let _ = win.destroy();
        }
    });
    if let Ok(mut g) = st.0.lock() {
        *g = Some(handle);
    };
    drop(st);
}

// ---------- 窗口 ----------

pub fn create_window(app: &AppHandle, url: &str) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.show();
        let _ = win.set_focus();
        return;
    }
    let own_origin = url::Url::parse(url)
        .map(|u| u.origin().ascii_serialization())
        .unwrap_or_default();
    let app_nav = app.clone();
    let webview_url = WebviewUrl::External(url.parse().unwrap());
    let builder = WebviewWindowBuilder::new(app, "main", webview_url)
        .title("IMI-LAN")
        .inner_size(1440.0, 900.0)
        .resizable(true)
        .visible(false)
        // 无边框:顶栏由网页自绘,与 Electron 版观感一致
        .decorations(false)
        .background_color(tauri::window::Color(0x0b, 0x0f, 0x14, 0xff))
        .initialization_script(WINDOW_BRIDGE_JS)
        .on_navigation(move |target| {
            let s = target.to_string();
            if s.starts_with(&own_origin) || s == "about:blank" {
                return true;
            }
            // 主窗口永远留在监控页面:外链(检查更新/关于页)交给系统浏览器,
            // 与 Electron 版 setWindowOpenHandler + will-navigate 行为一致。
            if s.starts_with("http://") || s.starts_with("https://") {
                let _ = app_nav.shell().open(&s, None);
            }
            false
        });
    match builder.build() {
        Ok(win) => {
            let app_close = app.clone();
            let last_max = Arc::new(AtomicBool::new(false));
            win.on_window_event(move |event| {
                match event {
                    WindowEvent::CloseRequested { api, .. } => {
                        api.prevent_close();
                        if let Some(w) = app_close.get_webview_window("main") {
                            let _ = w.hide();
                        }
                        schedule_release(&app_close);
                    }
                    // 最大化/还原时把状态推给页面,自绘按钮图标跟着切
                    // (Electron 版监听 maximize/unmaximize 事件,这里借 resize 触发)
                    WindowEvent::Resized(_) => {
                        if let Some(w) = app_close.get_webview_window("main") {
                            let m = w.is_maximized().unwrap_or(false);
                            if m != last_max.load(Ordering::SeqCst) {
                                last_max.store(m, Ordering::SeqCst);
                                let _ = w.emit("win:maximized", m);
                            }
                        }
                    }
                    _ => {}
                }
            });
            let _ = win.show();
            let _ = win.set_focus();
        }
        Err(e) => eprintln!("[window] create failed: {}", e),
    };
}

pub fn show_window(app: &AppHandle) {
    cancel_release(app);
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

// ---------- 托盘 ----------

pub fn create_tray(app: &AppHandle, engine: Arc<Engine>) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, "open", "打开监控", true, None::<&str>)?;
    let restart = MenuItem::with_id(app, "restart", "重启引擎", true, None::<&str>)?;
    let prefs = crate::prefs::load(app);
    // 开机自启只在打包版提供(开发版写入的是 cargo 路径,没有意义)
    let autostart = if cfg!(not(debug_assertions)) {
        Some(CheckMenuItem::with_id(
            app, "autostart", "开机自启", true,
            app.autolaunch().is_enabled().unwrap_or(false), None::<&str>,
        )?)
    } else {
        None
    };
    let firewall_item = MenuItem::with_id(app, "firewall", "修复网络权限（管理员）", true, None::<&str>)?;
    let release = CheckMenuItem::with_id(
        app, "release", "关窗 10 分钟后释放内存", true,
        prefs.release_window, None::<&str>,
    )?;
    let data_dir = MenuItem::with_id(app, "datadir", "打开数据目录", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;

    let mut items: Vec<Box<dyn IsMenuItem<tauri::Wry>>> = vec![Box::new(open), Box::new(restart)];
    if let Some(a) = &autostart {
        items.push(Box::new(a.clone()));
    }
    items.push(Box::new(firewall_item));
    items.push(Box::new(release.clone()));
    items.push(Box::new(data_dir));
    items.push(Box::new(PredefinedMenuItem::separator(app)?));
    items.push(Box::new(quit));
    let refs: Vec<&dyn IsMenuItem<tauri::Wry>> = items.iter().map(|b| b.as_ref()).collect();
    let menu = Menu::with_items(app, &refs)?;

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
                    let app2 = app.clone();
                    tauri::async_runtime::spawn(async move {
                        let ok = e.restart(true).await;
                        if !ok {
                            // 与 Electron 一致:重启失败要让人知道,别默默没反应
                            app2.dialog()
                                .message("重启失败,请检查 go2rtc 配置。")
                                .title("IMI-LAN")
                                .show(|_| {});
                        }
                    });
                }
                "autostart" => {
                    let enabled = app.autolaunch().is_enabled().unwrap_or(false);
                    let _ = if enabled { app.autolaunch().disable() } else { app.autolaunch().enable() };
                }
                "firewall" => firewall::repair_from_tray(app),
                "datadir" => {
                    let path = crate::paths::data_dir(app).to_string_lossy().to_string();
                    let _ = app.shell().open(&path, None);
                }
                "release" => {
                    let checked = release.is_checked().unwrap_or(true);
                    let mut prefs = crate::prefs::load(app);
                    prefs.release_window = checked;
                    crate::prefs::save(app, &prefs);
                    if !checked {
                        cancel_release(app);
                    } else if let Some(w) = app.get_webview_window("main") {
                        if !w.is_visible().unwrap_or(true) {
                            schedule_release(app);
                        }
                    }
                }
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
