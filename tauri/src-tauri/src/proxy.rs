//! 本地 HTTP 服务:内嵌 web/ 静态资源 + 反向代理 go2rtc + 助手路由。

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use axum::body::Body;
use axum::extract::ws::{Message as WsMessage, WebSocketUpgrade};
use axum::extract::{Request, State};
use axum::http::{header, HeaderMap, HeaderName, HeaderValue, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::{any, get};
use axum::Router;
use futures_util::{SinkExt, StreamExt};
use rust_embed::RustEmbed;
use tauri::AppHandle;

use crate::engine::Engine;
use crate::helper::Helper;

#[derive(RustEmbed)]
#[folder = "../../web"]
struct Assets;

/// 固定代理端口:页面的 origin(http://127.0.0.1:<port>)是 WebView2 localStorage
/// 的分区键,之前绑随机端口,每次启动 origin 都变,布局/画质/账号等设置
/// 每次启动全部归零(Electron 版从固定 19840 加载所以没这个问题)。
/// 19840=引擎 API,19841=Electron 助手,这里从 19842 起;被占用就依次后退,
/// 全占用再退回随机端口(设置退化为不持久,功能不受影响)。
const PREFERRED_PORTS: [u16; 8] = [19842, 19843, 19844, 19845, 19846, 19847, 19848, 19849];

#[derive(Clone)]
struct AppState {
    engine: Arc<Engine>,
    helper: Arc<Helper>,
    /// 复用同一个连接池:每请求新建 Client 会浪费连接和 TLS 会话
    http: reqwest::Client,
}

/// 启动代理服务,返回实际监听端口。
pub async fn serve(app: AppHandle, engine: Arc<Engine>, helper: Arc<Helper>) -> std::io::Result<u16> {
    let http = reqwest::Client::builder()
        // 只限建立连接的超时;不设总超时、响应体流式透传,与 Electron 直连
        // go2rtc 的行为一致(登录/云台等接口可能等云端几十秒)
        .connect_timeout(Duration::from_secs(5))
        .build()
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?;
    let state = AppState { engine, helper, http };
    let router = Router::new()
        .route("/api/ws", get(ws_proxy))
        .fallback(any(dispatch))
        .with_state(state);

    let mut listener = None;
    for port in PREFERRED_PORTS {
        if let Ok(l) = tokio::net::TcpListener::bind(("127.0.0.1", port)).await {
            listener = Some(l);
            break;
        }
    }
    let listener = match listener {
        Some(l) => l,
        None => tokio::net::TcpListener::bind("127.0.0.1:0").await?,
    };
    let port = listener.local_addr()?.port();
    let _ = app;
    tokio::spawn(async move {
        if let Err(e) = axum::serve(listener, router).await {
            eprintln!("[proxy] server error: {}", e);
        }
    });
    Ok(port)
}

async fn dispatch(State(state): State<AppState>, req: Request) -> Response {
    let uri = req.uri().clone();
    let path = uri.path().to_string();
    let query: HashMap<String, String> = uri.query()
        .map(|q| url::form_urlencoded::parse(q.as_bytes())
            .map(|(k, v)| (k.into_owned(), v.into_owned()))
            .collect())
        .unwrap_or_default();

    // 1. 助手路由优先
    if let Some(resp) = state.helper.handle(&path, &query).await {
        return resp;
    }

    // 2. 需要转发给 go2rtc 的路径
    if path == "/api" || path.starts_with("/api/")
        || path == "/ptz" || path.starts_with("/ptz/")
        || path.starts_with("/hls/") || path.starts_with("/static/")
    {
        return reverse_proxy(&state, req).await;
    }

    // 3. 内嵌静态资源
    serve_asset(&path)
}

fn serve_asset(path: &str) -> Response {
    let rel = path.trim_start_matches('/');
    let rel = if rel.is_empty() { "index.html" } else { rel };
    let bytes = load_asset(rel);
    match bytes {
        Some(data) => {
            let mime = mime_for(rel);
            (
                StatusCode::OK,
                [(header::CONTENT_TYPE, HeaderValue::from_static(mime)),
                 (header::CACHE_CONTROL, HeaderValue::from_static("no-store"))],
                data,
            ).into_response()
        }
        None => {
            // 非文件路径回退到 index.html(前端自行处理路由)
            if !rel.contains('.') {
                if let Some(data) = load_asset("index.html") {
                    return (
                        StatusCode::OK,
                        [(header::CONTENT_TYPE, HeaderValue::from_static("text/html; charset=utf-8")),
                         (header::CACHE_CONTROL, HeaderValue::from_static("no-store"))],
                        data,
                    ).into_response();
                }
            }
            (StatusCode::NOT_FOUND, "not found").into_response()
        }
    }
}

fn load_asset(rel: &str) -> Option<Vec<u8>> {
    if let Ok(dir) = std::env::var("IMI_DEV_WEB") {
        return std::fs::read(std::path::Path::new(&dir).join(rel)).ok();
    }
    Assets::get(rel).map(|f| f.data.to_vec())
}

fn mime_for(path: &str) -> &'static str {
    let ext = path.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
    match ext.as_str() {
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" | "map" => "application/json; charset=utf-8",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "svg" => "image/svg+xml",
        "ico" => "image/x-icon",
        "woff" | "woff2" => "font/woff2",
        "mp4" => "video/mp4",
        _ => "application/octet-stream",
    }
}

async fn reverse_proxy(state: &AppState, req: Request) -> Response {
    let method = req.method().clone();
    let uri = req.uri().clone();
    let headers = filter_request_headers(req.headers());
    let body = match axum::body::to_bytes(req.into_body(), usize::MAX).await {
        Ok(b) => b,
        Err(e) => return (StatusCode::BAD_REQUEST, e.to_string()).into_response(),
    };
    let target = format!("http://127.0.0.1:{}{}", state.engine.port(), uri);
    match state.http.request(method, &target).headers(headers).body(body.to_vec()).send().await {
        Ok(resp) => {
            let status = StatusCode::from_u16(resp.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
            let mut builder = Response::builder().status(status);
            for (k, v) in resp.headers() {
                // 响应侧保留 content-length(流式透传时 axum 按它计数),只去掉逐跳头
                if is_hop_by_hop(k) || k == header::TRANSFER_ENCODING {
                    continue;
                }
                if let Ok(name) = HeaderName::from_bytes(k.as_str().as_bytes()) {
                    if let Ok(value) = HeaderValue::from_bytes(v.as_bytes()) {
                        builder = builder.header(name, value);
                    }
                }
            }
            // 流式透传:不等整个响应体到齐再回,首字节延迟与直连一致
            builder.body(Body::from_stream(resp.bytes_stream()))
                .unwrap_or_else(|_| (StatusCode::BAD_GATEWAY, "proxy error").into_response())
        }
        Err(e) => (StatusCode::BAD_GATEWAY, format!("engine unavailable: {}", e)).into_response(),
    }
}

fn filter_request_headers(headers: &HeaderMap) -> HeaderMap {
    let mut out = HeaderMap::new();
    for (k, v) in headers {
        if is_hop_by_hop(k) || k == header::HOST || k == header::CONTENT_LENGTH {
            continue;
        }
        out.append(k, v.clone());
    }
    out
}

fn is_hop_by_hop(name: &HeaderName) -> bool {
    matches!(name.as_str(),
        "connection" | "keep-alive" | "proxy-authenticate" | "proxy-authorization"
        | "te" | "trailer" | "transfer-encoding" | "upgrade" | "host")
}

async fn ws_proxy(ws: WebSocketUpgrade, uri: Uri, State(state): State<AppState>) -> Response {
    let port = state.engine.port();
    ws.on_upgrade(move |socket| async move {
        let target = format!("ws://127.0.0.1:{}{}", port, uri);
        let (upstream, _) = match tokio_tungstenite::connect_async(&target).await {
            Ok(v) => v,
            Err(e) => { eprintln!("[proxy] ws connect failed: {}", e); return; }
        };
        let (mut up_tx, mut up_rx) = upstream.split();
        let (mut cl_tx, mut cl_rx) = socket.split();

        let to_up = async {
            while let Some(Ok(msg)) = cl_rx.next().await {
                let m = match msg {
                    WsMessage::Text(t) => Some(tokio_tungstenite::tungstenite::Message::Text(t.to_string().into())),
                    WsMessage::Binary(b) => Some(tokio_tungstenite::tungstenite::Message::Binary(b)),
                    WsMessage::Ping(b) => Some(tokio_tungstenite::tungstenite::Message::Ping(b)),
                    WsMessage::Pong(b) => Some(tokio_tungstenite::tungstenite::Message::Pong(b)),
                    WsMessage::Close(c) => Some(tokio_tungstenite::tungstenite::Message::Close(c.map(|c| {
                        tokio_tungstenite::tungstenite::protocol::CloseFrame {
                            code: tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode::from(c.code),
                            reason: c.reason.to_string().into(),
                        }
                    }))),
                };
                if let Some(m) = m {
                    if up_tx.send(m).await.is_err() { break; }
                }
            }
        };
        let to_cl = async {
            while let Some(Ok(msg)) = up_rx.next().await {
                let m = match msg {
                    tokio_tungstenite::tungstenite::Message::Text(t) => Some(WsMessage::Text(t.to_string().into())),
                    tokio_tungstenite::tungstenite::Message::Binary(b) => Some(WsMessage::Binary(b)),
                    tokio_tungstenite::tungstenite::Message::Ping(b) => Some(WsMessage::Ping(b)),
                    tokio_tungstenite::tungstenite::Message::Pong(b) => Some(WsMessage::Pong(b)),
                    tokio_tungstenite::tungstenite::Message::Close(c) => Some(WsMessage::Close(c.map(|c| {
                        axum::extract::ws::CloseFrame {
                            code: axum::extract::ws::CloseCode::from(c.code),
                            reason: c.reason.to_string().into(),
                        }
                    }))),
                    _ => None,
                };
                if let Some(m) = m {
                    if cl_tx.send(m).await.is_err() { break; }
                }
            }
        };
        let _ = tokio::join!(to_up, to_cl);
        let _ = cl_tx.close().await;
    })
}
