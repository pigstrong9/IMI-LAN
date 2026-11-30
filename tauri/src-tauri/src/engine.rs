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
    /// 串行化 start / restart / watchdog 抢救:一次只允许一个「杀-起」流程,
    /// 否则扫码重启和 10 秒看门狗会在端口空窗期各起一个引擎(实测出现过
    /// 两个 go2rtc 同时 spawn、第二个报端口占用)。
    op_lock: Arc<Mutex<()>>,
    state: Arc<Mutex<EngineState>>,
    quitting: Arc<AtomicBool>,
}

impl Engine {
    pub fn new(app: AppHandle, port: u16, quitting: Arc<AtomicBool>) -> Self {
        Self {
            app,
            port,
            op_lock: Arc::new(Mutex::new(())),
            state: Arc::new(Mutex::new(EngineState::default())),
            quitting,
        }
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

    async fn wait_engine(&self, ms: u64) -> bool {
        let end = std::time::Instant::now() + Duration::from_millis(ms);
        while std::time::Instant::now() < end {
            // 等待期间用户点了退出:立即放弃,别拖住 stop() 的锁
            if self.is_quitting() {
                return false;
            }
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

    /// 杀掉自己持有的引擎并回收子进程句柄(kill 后必须 wait,否则句柄泄漏)。
    async fn kill_owned(&self) {
        let mut st = self.state.lock().await;
        if st.owned {
            if let Some(child) = st.child.as_mut() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
        st.child = None;
    }

    /// 启动引擎。若端口已被占用则复用外部引擎。
    pub async fn start(&self) -> bool {
        let _guard = self.op_lock.lock().await;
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

    /// 停止自己拥有的引擎。同步上下文调用(退出流程),阻塞到杀完为止。
    pub fn stop(&self) {
        self.quitting.store(true, Ordering::SeqCst);
        let this = self.clone();
        let _ = tauri::async_runtime::block_on(async move {
            let _guard = this.op_lock.lock().await;
            this.kill_owned().await;
        });
    }

    /// 重启引擎。reload=true 时刷新页面(托盘手动重启用);
    /// 扫码后的重启不能刷新,否则会打断前端 onQrDone 的设备列表流程。
    pub async fn restart(&self, reload: bool) -> bool {
        let _guard = self.op_lock.lock().await;
        self.kill_owned().await;
        // 非自有的引擎:通过端口找 PID 结束。端口可能被无关服务接手,
        // 必须确认映像名是 go2rtc,不能按端口盲杀。
        if Self::port_open(self.port).await {
            if let Some(pid) = port_pid(self.port) {
                if is_engine_pid(pid) {
                    let mut cmd = Command::new("taskkill");
                    cmd.args(["/PID", &pid.to_string(), "/F"]);
                    #[cfg(windows)]
                    cmd.creation_flags(CREATE_NO_WINDOW);
                    let _ = cmd.output();
                }
            }
        }
        for _ in 0..40 {
            // 退出流程(托盘/系统关机)会把 quitting 置位:立刻放弃,
            // 否则 stop() 在它后面等同一把 op_lock 会冻结主线程。
            if self.is_quitting() { return false; }
            if !Self::port_open(self.port).await { break; }
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
        // 也不要在退出过程中再 spawn 新引擎,那会留下孤儿进程。
        if self.is_quitting() { return false; }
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
            if Self::port_open(self.port).await {
                continue;
            }
            // 拿不到锁说明 start/restart 正在杀-起,引擎很快会回来,不插手
            let Ok(_guard) = self.op_lock.try_lock() else { continue };
            if self.is_quitting() || Self::port_open(self.port).await {
                continue;
            }
            paths::log_line(
                &paths::helper_log_path(&self.app),
                "engine watchdog: port closed, respawning",
            );
            let Some(child) = self.spawn_child() else { continue };
            {
                let mut st = self.state.lock().await;
                st.child = Some(child);
                st.owned = true;
            }
            if self.wait_engine(20000).await {
                if let Some(win) = self.app.get_webview_window("main") {
                    let _ = win.reload();
                }
            }
        }
    }
}

fn port_pid(port: u16) -> Option<u32> {
    let mut cmd = Command::new("netstat");
    cmd.args(["-ano", "-p", "tcp"]);
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);
    let out = cmd.output().ok()?;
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

/// 端口对应的 PID 是否真的是 go2rtc；避免端口被其他软件接手时误杀。
fn is_engine_pid(pid: u32) -> bool {
    #[cfg(windows)]
    {
        let mut cmd = Command::new("tasklist");
        cmd.args(["/FI", &format!("PID eq {}", pid), "/FO", "CSV", "/NH"]);
        cmd.creation_flags(CREATE_NO_WINDOW);
        match cmd.output() {
            Ok(out) => String::from_utf8_lossy(&out.stdout).to_lowercase().contains("go2rtc"),
            Err(_) => false,
        }
    }
    #[cfg(not(windows))]
    {
        let _ = pid;
        true
    }
}
