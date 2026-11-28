use std::fs::File;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use tauri::{AppHandle, Manager};
use tokio::sync::Mutex;

use crate::paths;

#[cfg(windows)]
use std::os::windows::process::CommandExt;
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x08000000;

#[derive(Default)]
struct EngineState {
    child: Option<Child>,
    owned: bool,
}

#[derive(Clone)]
pub struct Engine {
    app: AppHandle,
    port: u16,
    state: Arc<Mutex<EngineState>>,
    quitting: Arc<AtomicBool>,
}

impl Engine {
    pub fn new(app: AppHandle, port: u16, quitting: Arc<AtomicBool>) -> Self {
        Self { app, port, state: Arc::new(Mutex::new(EngineState::default())), quitting }
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    pub fn set_quitting(&self) {
        self.quitting.store(true, Ordering::SeqCst);
    }

    pub fn is_quitting(&self) -> bool {
        self.quitting.load(Ordering::SeqCst)
    }

    pub async fn port_open(port: u16) -> bool {
        let addr = std::net::SocketAddr::from(([127, 0, 0, 1], port));
        tokio::time::timeout(Duration::from_millis(800), tokio::net::TcpStream::connect(addr))
            .await
            .map(|r| r.is_ok())
            .unwrap_or(false)
    }

    async fn http_ok(&self) -> bool {
        let url = format!("http://127.0.0.1:{}/api", self.port);
        match reqwest::Client::builder().timeout(Duration::from_secs(2)).build() {
            Ok(client) => client.get(url).send().await.map(|r| r.status().as_u16() < 500).unwrap_or(false),
            Err(_) => false,
        }
    }

    pub async fn wait_engine(&self, ms: u64) -> bool {
        let end = std::time::Instant::now() + Duration::from_millis(ms);
        while std::time::Instant::now() < end {
            if self.http_ok().await {
                return true;
            }
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
        false
    }

    fn spawn_child(&self) -> Option<Child> {
        let exe = paths::engine_path(&self.app);
        if !exe.exists() {
            return None;
        }
        let log = paths::engine_log_path(&self.app);
        let out = File::options().create(true).append(true).open(&log).ok();
        let err = out.as_ref().and_then(|f| f.try_clone().ok());
        let mut cmd = Command::new(&exe);
        cmd.arg("-config").arg(paths::config_path(&self.app));
        cmd.current_dir(exe.parent().unwrap_or(std::path::Path::new(".")));
        cmd.stdin(Stdio::null());
        if let Some(f) = out { cmd.stdout(Stdio::from(f)); }
        if let Some(f) = err { cmd.stderr(Stdio::from(f)); }
        #[cfg(windows)]
        cmd.creation_flags(CREATE_NO_WINDOW);
        cmd.spawn().ok()
    }

    /// 启动引擎。若端口已被占用则复用外部引擎。
    pub async fn start(&self) -> bool {
        if Self::port_open(self.port).await {
            let mut st = self.state.lock().await;
            st.owned = false;
            return true;
        }
        let Some(child) = self.spawn_child() else { return false };
        {
            let mut st = self.state.lock().await;
            st.child = Some(child);
            st.owned = true;
        }
        self.wait_engine(20000).await
    }

    /// 停止自己拥有的引擎。
    pub fn stop(&self) {
        if let Ok(mut st) = self.state.try_lock() {
            if st.owned {
                if let Some(child) = st.child.as_mut() {
                    let _ = child.kill();
                }
            }
            st.child = None;
        }
    }

    /// 重启引擎。reload=true 时刷新页面(托盘手动重启用);
    /// 扫码后的重启不能刷新,否则会打断前端 onQrDone 的设备列表流程。
    pub async fn restart(&self, reload: bool) -> bool {
        {
            let mut st = self.state.lock().await;
            if st.owned {
                if let Some(child) = st.child.as_mut() {
                    let _ = child.kill();
                    let _ = child.wait();
                }
                st.child = None;
            }
        }
        // 非自有的引擎:通过端口找 PID 结束
        if let Some(pid) = port_pid(self.port) {
            let _ = Command::new("taskkill")
                .args(["/PID", &pid.to_string(), "/F"])
                .output();
        }
        for _ in 0..40 {
            if !Self::port_open(self.port).await { break; }
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
        let Some(child) = self.spawn_child() else { return false };
        {
            let mut st = self.state.lock().await;
            st.child = Some(child);
            st.owned = true;
        }
        let ok = self.wait_engine(20000).await;
        if reload {
            if let Some(win) = self.app.get_webview_window("main") {
                let _ = win.reload();
            }
        }
        ok
    }

    /// 兜底看门狗:引擎无论被谁启动,一旦退出且端口空了就接管重启。
    pub async fn watchdog(self: Arc<Self>) {
        loop {
            tokio::time::sleep(Duration::from_secs(10)).await;
            if self.is_quitting() {
                continue;
            }
            if !Self::port_open(self.port).await {
                paths::log_line(
                    &paths::helper_log_path(&self.app),
                    "engine watchdog: port closed, respawning",
                );
                if let Some(child) = self.spawn_child() {
                    let mut st = self.state.lock().await;
                    st.child = Some(child);
                    st.owned = true;
                    drop(st);
                    if self.wait_engine(20000).await {
                        if let Some(win) = self.app.get_webview_window("main") {
                            let _ = win.reload();
                        }
                    }
                }
            }
        }
    }
}

fn port_pid(port: u16) -> Option<u32> {
    let out = Command::new("netstat")
        .args(["-ano", "-p", "tcp"])
        .output()
        .ok()?;
    let text = String::from_utf8_lossy(&out.stdout);
    let want = port.to_string();
    for line in text.lines() {
        // 形如: TCP  127.0.0.1:19840  0.0.0.0:0  LISTENING  <pid>
        // 按列解析并精确比较端口,避免 ":1984" 误匹配 ":19840" 这类前缀端口
        let cols: Vec<&str> = line.split_whitespace().collect();
        if cols.len() >= 5 && cols[3].eq_ignore_ascii_case("LISTENING") {
            if cols[1].rsplit(':').next() == Some(want.as_str()) {
                if let Some(pid) = cols[4].parse::<u32>().ok() {
                    return Some(pid);
                }
            }
        }
    }
    None
}
