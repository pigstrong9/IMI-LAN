use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use tauri::{path::BaseDirectory, AppHandle, Manager};

/// 可写数据目录。便携模式(IMI_PORTABLE=1)下退回到 exe 所在目录,
/// 与 Electron 便携版行为一致。
pub fn data_dir(app: &AppHandle) -> PathBuf {
    if std::env::var_os("IMI_PORTABLE").is_some() {
        if let Ok(mut p) = std::env::current_exe() {
            p.pop();
            return p;
        }
    }
    app.path()
        .app_data_dir()
        .unwrap_or_else(|_| std::env::temp_dir().join("imi-lan"))
}

pub fn resource_dir(app: &AppHandle) -> PathBuf {
    app.path()
        .resource_dir()
        .unwrap_or_else(|_| std::env::current_exe().unwrap_or_default().parent().unwrap_or(Path::new(".")).to_path_buf())
}

/// 随包携带的 go2rtc 引擎(bundle.resources 里的 resources/go2rtc.exe)
pub fn engine_path(app: &AppHandle) -> PathBuf {
    // 开发模式直接用仓库根目录的引擎(与 Electron 版 ROOT 行为一致)
    if cfg!(debug_assertions) {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("..").join("..").join("go2rtc.exe");
        if root.exists() {
            return root;
        }
    }
    if let Ok(p) = app.path().resolve("resources/go2rtc.exe", BaseDirectory::Resource) {
        return p;
    }
    resource_dir(app).join("resources").join("go2rtc.exe")
}

pub fn config_path(app: &AppHandle) -> PathBuf {
    data_dir(app).join("go2rtc.yaml")
}

pub fn helper_log_path(app: &AppHandle) -> PathBuf {
    data_dir(app).join("qr-login.log")
}

pub fn engine_log_path(app: &AppHandle) -> PathBuf {
    data_dir(app).join("engine.log")
}

/// 首次运行:建目录,把包内默认配置复制到可写目录。
pub fn ensure_data_dir(app: &AppHandle) {
    let data = data_dir(app);
    let _ = fs::create_dir_all(&data);
    let cfg = config_path(app);
    if cfg.exists() {
        return;
    }
    let seed = resource_dir(app).join("resources").join("go2rtc.yaml");
    if seed != cfg && seed.exists() {
        let _ = fs::copy(&seed, &cfg);
    }
}

/// 从 go2rtc.yaml 解析 api.listen 里的端口,失败返回默认值 19840。
pub fn read_api_port(config: &Path) -> u16 {
    let Ok(text) = fs::read_to_string(config) else { return 19840 };
    let mut in_api = false;
    for line in text.lines() {
        if line.trim_end() == "api:" {
            in_api = true;
            continue;
        }
        if in_api && !line.starts_with(char::is_whitespace) && !line.trim().is_empty() {
            break;
        }
        if !in_api {
            continue;
        }
        let t = line.trim();
        if let Some(rest) = t.strip_prefix("listen:") {
            let rest = rest.trim().trim_matches('"').trim_matches('\'');
            if let Some(port) = rest.rsplit(':').next().and_then(|p| p.parse::<u16>().ok()) {
                return port;
            }
        }
    }
    19840
}

/// 启动时把旧配置里的 1984 迁移到 19840(与 Electron 版一致)。
pub fn migrate_legacy_port(config: &Path) {
    let Ok(text) = fs::read_to_string(config) else { return };
    if !text.contains("listen: \"127.0.0.1:1984\"") {
        return;
    }
    let next = text.replace("listen: \"127.0.0.1:1984\"", "listen: \"127.0.0.1:19840\"");
    let _ = write_atomic(config, next.as_bytes());
}

/// 原子写入(临时文件 + 重命名),避免 go2rtc 与助手互相覆盖。
pub fn write_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let tmp = path.with_extension(format!("{}.tmp", std::process::id()));
    {
        let mut f = fs::File::create(&tmp)?;
        f.write_all(bytes)?;
        f.flush()?;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
    }
    fs::rename(&tmp, path)
}

pub fn log_line(path: &Path, message: &str) {
    use std::io::Write;
    // 简单滚动,避免日志无限增长
    if let Ok(meta) = fs::metadata(path) {
        if meta.len() > 512 * 1024 {
            let _ = fs::rename(path, path.with_extension("log.1"));
        }
    }
    if let Ok(mut f) = fs::OpenOptions::new().create(true).append(true).open(path) {
        let _ = writeln!(f, "{} {}", chrono_stamp(), message);
    }
}

fn chrono_stamp() -> String {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    // 简单格式化为本地日期时间(不引入 chrono 依赖)
    let days = (secs / 86400) as i64;
    let rem = secs % 86400;
    let (y, m, d) = civil_from_days(days);
    format!(
        "{:04}-{:02}-{:02} {:02}:{:02}:{:02}",
        y,
        m,
        d,
        rem / 3600,
        (rem % 3600) / 60,
        rem % 60
    )
}

fn civil_from_days(z: i64) -> (i64, i64, i64) {
    let z = z + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (y + if m <= 2 { 1 } else { 0 }, m, d)
}
