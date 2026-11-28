//! HTTP + WebSocket surface: static bundle, JSON RPC, and one pty socket.

#[cfg(unix)]
use std::io::{BufRead, BufReader, Write};
use std::net::SocketAddr;
#[cfg(unix)]
use std::os::unix::net::UnixStream;
use std::path::PathBuf;
use std::sync::Arc;
use std::{collections::HashSet, sync::Mutex};

use axum::body::Bytes;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path as AxumPath, Query, State};
use axum::http::{header, HeaderMap, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::sync::{broadcast, mpsc};

use crate::assets;
use crate::auth;
use crate::pool::{EventSink, WorkerLaunch, WorkerPool};
use crate::rpc::{self, Ctx};

#[derive(Clone)]
pub struct AppState {
    pub token: Arc<String>,
    pub worker: WorkerLaunch,
    /// CLI notifications and agent reports, fanned out to every open tab.
    pub events: broadcast::Sender<String>,
    pub test_mode: bool,
    pub port: u16,
    pub socket: String,
    /// Socket of a running `muis-daemon`, when the browser hosts should share
    /// its workers. `None` keeps the pre-daemon behaviour: a pool per tab.
    #[cfg_attr(not(unix), allow(dead_code))]
    pub daemon: Option<PathBuf>,
}

#[derive(Deserialize)]
struct TokenQuery {
    #[serde(default)]
    t: Option<String>,
    /// `?spectate=1` attaches read-only: writes are dropped by the server.
    #[serde(default)]
    spectate: Option<String>,
}

/// A bound listener plus the port the OS actually gave us.
pub struct Bound {
    listener: tokio::net::TcpListener,
    pub port: u16,
}

pub async fn bind(addr: &str) -> Result<Bound, String> {
    let listener = tokio::net::TcpListener::bind(addr)
        .await
        .map_err(|e| format!("cannot listen on {addr}: {e}"))?;
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    Ok(Bound { listener, port })
}

pub async fn run(bound: Bound, state: AppState) -> Result<(), String> {
    axum::serve(bound.listener, app(state))
        .await
        .map_err(|e| e.to_string())
}

pub fn app(state: AppState) -> Router {
    Router::new()
        .route("/", get(index))
        .route("/healthz", get(health))
        .route("/ws", get(ws_handler))
        .route("/rpc/{method}", post(rpc_handler))
        .fallback(static_handler)
        .with_state(state)
}

fn host_of(headers: &HeaderMap) -> Option<&str> {
    headers
        .get(header::HOST)
        .and_then(|value| value.to_str().ok())
}

fn origin_of(headers: &HeaderMap) -> Option<&str> {
    headers
        .get(header::ORIGIN)
        .and_then(|value| value.to_str().ok())
}

/// A request from a page or process that has no business here.
fn guard(state: &AppState, headers: &HeaderMap) -> Option<Response> {
    if !auth::host_allowed(host_of(headers)) {
        return Some((StatusCode::FORBIDDEN, "host not allowed").into_response());
    }
    if !auth::origin_allowed(origin_of(headers), state.port) {
        return Some((StatusCode::FORBIDDEN, "origin not allowed").into_response());
    }
    None
}

fn presented_token(query: &TokenQuery, headers: &HeaderMap) -> Option<String> {
    query.t.clone().or_else(|| {
        headers
            .get("x-muis-token")
            .and_then(|value| value.to_str().ok())
            .map(str::to_string)
    })
}

async fn health() -> &'static str {
    "ok"
}

async fn index(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if let Some(rejected) = guard(&state, &headers) {
        return rejected;
    }
    let html = assets::index_html(&state.token);
    (
        [
            (header::CONTENT_TYPE, "text/html; charset=utf-8"),
            (header::CACHE_CONTROL, "no-store"),
        ],
        html,
    )
        .into_response()
}

async fn static_handler(State(state): State<AppState>, headers: HeaderMap, uri: Uri) -> Response {
    if let Some(rejected) = guard(&state, &headers) {
        return rejected;
    }
    let path = uri.path().trim_start_matches('/');
    if path.is_empty() || path == "index.html" {
        return index(State(state), headers).await;
    }
    if path.contains("..") {
        return (StatusCode::NOT_FOUND, "not found").into_response();
    }
    let Some(bytes) = assets::get(path) else {
        return (StatusCode::NOT_FOUND, "not found").into_response();
    };
    let cache = if path.starts_with("assets/") {
        "public, max-age=31536000, immutable"
    } else {
        "no-store"
    };
    (
        [
            (header::CONTENT_TYPE, assets::content_type(path)),
            (header::CACHE_CONTROL, cache),
        ],
        bytes,
    )
        .into_response()
}

async fn rpc_handler(
    State(state): State<AppState>,
    AxumPath(method): AxumPath<String>,
    Query(query): Query<TokenQuery>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if let Some(rejected) = guard(&state, &headers) {
        return rejected;
    }
    if !auth::token_matches(&state.token, presented_token(&query, &headers).as_deref()) {
        return (StatusCode::UNAUTHORIZED, "bad token").into_response();
    }
    let args: Value = if body.is_empty() {
        json!({})
    } else {
        match serde_json::from_slice(&body) {
            Ok(value) => value,
            Err(e) => {
                return (StatusCode::BAD_REQUEST, format!("invalid json: {e}")).into_response()
            }
        }
    };
    let ctx = Ctx {
        test_mode: state.test_mode,
    };
    match rpc::dispatch(ctx, &method, &args).await {
        Ok(value) => Json(value).into_response(),
        Err(message) => {
            log::warn!("rpc {method} failed: {message}");
            (StatusCode::INTERNAL_SERVER_ERROR, message).into_response()
        }
    }
}

async fn ws_handler(
    ws: WebSocketUpgrade,
    State(state): State<AppState>,
    Query(query): Query<TokenQuery>,
    headers: HeaderMap,
) -> Response {
    if let Some(rejected) = guard(&state, &headers) {
        return rejected;
    }
    if !auth::token_matches(&state.token, presented_token(&query, &headers).as_deref()) {
        return (StatusCode::UNAUTHORIZED, "bad token").into_response();
    }
    let read_only = query.spectate.as_deref() == Some("1");
    ws.on_upgrade(move |socket| handle_socket(socket, state, read_only))
}

/// Where one browser tab's frames go: a shared daemon connection, or a pool
/// this tab owns. In daemon mode closing the tab only detaches.
enum WsBackend {
    #[cfg(unix)]
    Daemon(DaemonConn),
    Local(Arc<WorkerPool>),
}

impl WsBackend {
    async fn spawn(&self, session: &str) -> Result<(), String> {
        match self {
            #[cfg(unix)]
            Self::Daemon(conn) => conn.request(&muis_daemon::protocol::Request::Spawn {
                session: session.to_string(),
            }),
            Self::Local(pool) => {
                let pool = Arc::clone(pool);
                let session = session.to_string();
                tokio::task::spawn_blocking(move || pool.spawn_session(&session))
                    .await
                    .map_err(|e| e.to_string())?
            }
        }
    }

    async fn send(&self, session: &str, line: &str) -> Result<(), String> {
        match self {
            #[cfg(unix)]
            Self::Daemon(conn) => conn.request(&muis_daemon::protocol::Request::Send {
                session: session.to_string(),
                line: line.to_string(),
            }),
            Self::Local(pool) => pool.send_line(session, line),
        }
    }

    async fn stop(&self, session: &str) -> Result<(), String> {
        match self {
            #[cfg(unix)]
            Self::Daemon(conn) => conn.request(&muis_daemon::protocol::Request::Stop {
                session: session.to_string(),
            }),
            Self::Local(pool) => {
                let pool = Arc::clone(pool);
                let session = session.to_string();
                tokio::task::spawn_blocking(move || pool.stop_session(&session))
                    .await
                    .map_err(|e| e.to_string())
            }
        }
    }
}

#[cfg(unix)]
impl Drop for DaemonConn {
    fn drop(&mut self) {
        // The reader thread holds a cloned fd, so dropping our end alone
        // would not give the daemon EOF. Shut the whole socket down.
        if let Ok(stream) = self.stream.lock() {
            let _ = stream.shutdown(std::net::Shutdown::Both);
        }
    }
}

/// A blocking connection to `muis-daemon`. The reader thread filters events to
/// the sessions this browser tab attached to, because the daemon broadcasts
/// everything to every connection.
#[cfg(unix)]
struct DaemonConn {
    stream: Mutex<UnixStream>,
    pending: Arc<Mutex<Option<String>>>,
}

#[cfg(unix)]
impl DaemonConn {
    fn connect(
        socket: &std::path::Path,
        subscribed: Arc<Mutex<HashSet<String>>>,
        tx: mpsc::UnboundedSender<String>,
    ) -> Option<Self> {
        let mut stream = UnixStream::connect(socket).ok()?;
        let hello = serde_json::to_string(&muis_daemon::protocol::Request::Hello {
            role: muis_daemon::protocol::Role::Client,
        })
        .ok()?;
        stream
            .write_all(format!("{hello}\n").as_bytes())
            .and_then(|()| stream.flush())
            .ok()?;
        let reader = stream.try_clone().ok()?;
        let pending = Arc::new(Mutex::new(None::<String>));
        let pending_reader = Arc::clone(&pending);
        std::thread::spawn(move || {
            for line in BufReader::new(reader).lines().map_while(Result::ok) {
                if line.trim().is_empty() {
                    continue;
                }
                match serde_json::from_str::<muis_daemon::protocol::Reply>(&line) {
                    Ok(muis_daemon::protocol::Reply::Event { session_id, frame }) => {
                        if !subscribed.lock().unwrap().contains(&session_id) {
                            continue;
                        }
                        let out = json!({ "session_id": session_id, "frame": frame });
                        if tx.send(out.to_string()).is_err() {
                            break;
                        }
                    }
                    Ok(muis_daemon::protocol::Reply::Error { message }) => {
                        let session = pending_reader.lock().unwrap().take().unwrap_or_default();
                        if session.is_empty() || !subscribed.lock().unwrap().contains(&session) {
                            continue;
                        }
                        let out = json!({
                            "session_id": session,
                            "frame": { "type": "error", "pty_id": "", "message": message },
                        });
                        if tx.send(out.to_string()).is_err() {
                            break;
                        }
                    }
                    Ok(_) => {}
                    Err(e) => log::debug!("muis-daemon: undecodable reply: {e}"),
                }
            }
            log::debug!("muis-daemon connection ended");
        });
        Some(Self {
            stream: Mutex::new(stream),
            pending,
        })
    }

    fn request(&self, request: &muis_daemon::protocol::Request) -> Result<(), String> {
        use muis_daemon::protocol::Request;
        let session = match request {
            Request::Spawn { session } | Request::Send { session, .. } => Some(session.clone()),
            Request::Stop { session } => Some(session.clone()),
            _ => None,
        };
        *self.pending.lock().unwrap() = session;
        let line = serde_json::to_string(request).map_err(|e| e.to_string())?;
        let mut stream = self.stream.lock().unwrap();
        stream
            .write_all(format!("{line}\n").as_bytes())
            .and_then(|()| stream.flush())
            .map_err(|e| format!("muis-daemon write failed: {e}"))
    }
}

/// One browser tab: attach to a shared daemon when one is listening, else own
/// a local pool. Closing the tab detaches in daemon mode; it stops only the
/// pool it owns.
async fn handle_socket(mut socket: WebSocket, state: AppState, read_only: bool) {
    let (frames_tx, mut frames_rx) = mpsc::unbounded_channel::<String>();
    let sink_tx = frames_tx.clone();
    let sink: EventSink = Arc::new(move |event| {
        let line = match serde_json::to_string(&event) {
            Ok(line) => line,
            Err(e) => {
                log::error!("worker event serialize failed: {e}");
                return true;
            }
        };
        sink_tx.send(line).is_ok()
    });

    let subscribed = Arc::new(Mutex::new(HashSet::<String>::new()));
    #[cfg(unix)]
    let backend = match state.daemon.as_deref() {
        Some(socket) => {
            match DaemonConn::connect(socket, Arc::clone(&subscribed), frames_tx.clone()) {
                Some(conn) => {
                    log::info!("browser tab attached to muis-daemon");
                    WsBackend::Daemon(conn)
                }
                None => {
                    log::info!("muis-daemon unavailable; this browser tab owns its workers");
                    WsBackend::Local(Arc::new(WorkerPool::new(
                        sink,
                        state.worker.clone(),
                        state.socket.clone(),
                    )))
                }
            }
        }
        None => WsBackend::Local(Arc::new(WorkerPool::new(
            sink,
            state.worker.clone(),
            state.socket.clone(),
        ))),
    };
    #[cfg(not(unix))]
    let backend = WsBackend::Local(Arc::new(WorkerPool::new(
        sink,
        state.worker.clone(),
        state.socket.clone(),
    )));

    let mut events = state.events.subscribe();

    loop {
        tokio::select! {
            incoming = socket.recv() => {
                match incoming {
                    Some(Ok(Message::Text(text))) => {
                        if let Err(message) =
                            handle_frame(&backend, &text, read_only, &subscribed).await
                        {
                            log::debug!("ws frame rejected: {message}");
                        }
                    }
                    Some(Ok(Message::Close(_))) | None => break,
                    Some(Ok(_)) => {}
                    Some(Err(e)) => {
                        log::debug!("ws error: {e}");
                        break;
                    }
                }
            }
            Some(line) = frames_rx.recv() => {
                if socket.send(Message::Text(line.into())).await.is_err() {
                    break;
                }
            }
            event = events.recv() => {
                if let Ok(line) = event {
                    if socket.send(Message::Text(line.into())).await.is_err() {
                        break;
                    }
                }
            }
        }
    }

    match backend {
        #[cfg(unix)]
        WsBackend::Daemon(_) => {
            log::info!("browser tab detached; its workers stay with muis-daemon");
        }
        WsBackend::Local(pool) => {
            log::info!("browser tab gone; stopping its workers");
            let pool_for_stop = Arc::clone(&pool);
            let _ = tokio::task::spawn_blocking(move || pool_for_stop.stop_all()).await;
        }
    }
}

#[derive(Deserialize)]
struct ClientFrame {
    op: String,
    #[serde(default)]
    session_id: String,
    #[serde(default)]
    line: String,
}

async fn handle_frame(
    backend: &WsBackend,
    text: &str,
    read_only: bool,
    #[cfg_attr(not(unix), allow(unused_variables))] subscribed: &Arc<Mutex<HashSet<String>>>,
) -> Result<(), String> {
    let frame: ClientFrame = serde_json::from_str(text).map_err(|e| e.to_string())?;
    match frame.op.as_str() {
        "spawn" => {
            #[cfg(unix)]
            subscribed.lock().unwrap().insert(frame.session_id.clone());
            backend.spawn(&frame.session_id).await
        }
        "send" => {
            if read_only {
                return Err("read-only attachment".to_string());
            }
            backend.send(&frame.session_id, &frame.line).await
        }
        "stop" => {
            if read_only {
                return Err("read-only attachment".to_string());
            }
            #[cfg(unix)]
            subscribed.lock().unwrap().remove(&frame.session_id);
            backend.stop(&frame.session_id).await
        }
        other => Err(format!("unknown op: {other}")),
    }
}

/// Bind `addr`, or let the OS pick when the port is 0.
pub fn socket_addr(host: &str, port: u16) -> Result<SocketAddr, String> {
    let host: std::net::IpAddr = host.parse().map_err(|_| format!("bad host: {host}"))?;
    Ok(SocketAddr::new(host, port))
}
