//! End-to-end: the real `muis-server` binary, its embedded bundle, a real
//! WebSocket, and a real pty spawned by the worker mode of the same binary.
//!
//! Unix-only because it writes to `/bin/sh`; the code under test is shared.

#![cfg(unix)]

use std::process::Stdio;
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use serde_json::json;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;
use tokio::process::{Child, Command};
use tokio_tungstenite::tungstenite::Message;

struct Server {
    child: Child,
    port: u16,
    token: String,
}

impl Server {
    async fn start() -> Server {
        let mut child = Command::new(env!("CARGO_BIN_EXE_muis-server"))
            .args(["--no-open", "--testmode", "--port", "0"])
            .env(
                "MUIS_SOCKET_NAME",
                format!("muis-e2e-{}", std::process::id()),
            )
            .env(
                "MUIS_HOME",
                std::env::temp_dir().join(format!("muis-e2e-home-{}", std::process::id())),
            )
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .expect("spawn muis-server");

        let stdout = child.stdout.take().expect("stdout");
        let mut lines = BufReader::new(stdout).lines();
        let banner = tokio::time::timeout(Duration::from_secs(20), lines.next_line())
            .await
            .expect("server printed its url")
            .expect("read banner")
            .expect("banner line");

        // Keep draining so the child never blocks on a full pipe.
        tokio::spawn(async move { while let Ok(Some(_)) = lines.next_line().await {} });

        let (port, token) = parse_banner(&banner).unwrap_or_else(|| panic!("bad banner: {banner}"));
        Server { child, port, token }
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.child.start_kill();
    }
}

fn parse_banner(line: &str) -> Option<(u16, String)> {
    let rest = line.strip_prefix("muis serve: http://127.0.0.1:")?;
    let (port, rest) = rest.split_once("/?t=")?;
    Some((port.parse().ok()?, rest.trim().to_string()))
}

/// Minimal HTTP/1.1 request: no client library in the test dependency tree.
async fn http(port: u16, method: &str, path: &str, body: Option<&str>) -> (u16, String) {
    let mut stream = TcpStream::connect(("127.0.0.1", port))
        .await
        .expect("connect");
    let body = body.unwrap_or("");
    let request = format!(
        "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\
         Content-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
        body.len()
    );
    stream.write_all(request.as_bytes()).await.unwrap();
    let mut raw = Vec::new();
    stream.read_to_end(&mut raw).await.unwrap();
    let text = String::from_utf8_lossy(&raw).into_owned();
    let status = text
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);
    let body = text.split("\r\n\r\n").nth(1).unwrap_or("").to_string();
    (status, body)
}

#[cfg(unix)]
fn write_worker_script(dir: &std::path::Path) -> std::path::PathBuf {
    use std::os::unix::fs::PermissionsExt;
    let path = dir.join("worker.sh");
    let server = env!("CARGO_BIN_EXE_muis-server");
    std::fs::write(
        &path,
        format!("#!/bin/sh\nexec \"{server}\" --muis-worker \"$@\"\n"),
    )
    .unwrap();
    let mut perms = std::fs::metadata(&path).unwrap().permissions();
    perms.set_mode(0o755);
    std::fs::set_permissions(&path, perms).unwrap();
    path
}

#[cfg(unix)]
async fn daemon_status(socket: &std::path::Path) -> Vec<String> {
    use muis_daemon::protocol::{Reply, Request};
    use std::io::{BufRead, BufReader, Write};
    let mut stream = std::os::unix::net::UnixStream::connect(socket).expect("daemon connect");
    stream
        .set_read_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    let line = serde_json::to_string(&Request::Status).unwrap();
    stream.write_all(format!("{line}\n").as_bytes()).unwrap();
    let mut reader = BufReader::new(stream);
    let mut reply = String::new();
    reader.read_line(&mut reply).unwrap();
    match serde_json::from_str::<Reply>(reply.trim()).unwrap() {
        Reply::Status { sessions, .. } => sessions,
        other => panic!("expected status, got {other:?}"),
    }
}

/// A browser tab attached to `muis-daemon` survives closing the tab and gets
/// the buffered tail back on the next attach.
#[cfg(unix)]
#[tokio::test]
async fn browser_tab_detaches_from_daemon_and_reattaches() {
    // The daemon binary is another workspace package; `cargo test -p
    // muis-server` alone does not build it.
    let Some(daemon_bin) = std::path::Path::new(env!("CARGO_BIN_EXE_muis-server"))
        .parent()
        .map(|dir| dir.join("muis-daemon"))
        .filter(|path| path.is_file())
    else {
        return;
    };

    let dir = std::env::temp_dir().join(format!("muis-e2e-daemon-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let daemon_socket = dir.join("daemon.sock");
    let worker = write_worker_script(&dir);

    let mut daemon = Command::new(daemon_bin)
        .arg("--socket")
        .arg(&daemon_socket)
        .arg("--worker")
        .arg(&worker)
        .arg("--history-dir")
        .arg(dir.join("history"))
        .args(["--idle-seconds", "0"])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .expect("spawn daemon");

    let mut child = Command::new(env!("CARGO_BIN_EXE_muis-server"))
        .args(["--no-open", "--port", "0", "--daemon"])
        .arg(&daemon_socket)
        .env("MUIS_HOME", dir.join("home"))
        .env(
            "MUIS_SOCKET_NAME",
            format!("muis-e2e-daemon-{}", std::process::id()),
        )
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .expect("spawn server");
    let stdout = child.stdout.take().expect("stdout");
    let mut lines = BufReader::new(stdout).lines();
    let banner = tokio::time::timeout(Duration::from_secs(20), lines.next_line())
        .await
        .expect("banner")
        .expect("read")
        .expect("line");
    let (port, token) = parse_banner(&banner).expect("banner url");
    tokio::spawn(async move { while let Ok(Some(_)) = lines.next_line().await {} });

    let url = format!("ws://127.0.0.1:{port}/ws?t={token}");
    let (mut ws, _) = tokio_tungstenite::connect_async(&url)
        .await
        .expect("ws connect");
    send_frame(&mut ws, json!({ "op": "spawn", "session_id": "s1" })).await;
    send_frame(
        &mut ws,
        json!({
            "op": "send",
            "session_id": "s1",
            "line": json!({
                "type": "spawn", "pty_id": "t1", "shell": "/bin/sh",
                "cwd": "/tmp", "cols": 80, "rows": 24,
            }).to_string(),
        }),
    )
    .await;
    send_frame(
        &mut ws,
        json!({
            "op": "send",
            "session_id": "s1",
            "line": json!({
                "type": "write", "pty_id": "t1",
                "data_b64": base64("printf 'daemon-reattach-ok\\n'\n"),
            }).to_string(),
        }),
    )
    .await;
    let seen = read_until(&mut ws, "daemon-reattach-ok").await;
    assert!(seen.contains("daemon-reattach-ok"), "output: {seen}");

    drop(ws);
    tokio::time::sleep(Duration::from_millis(200)).await;
    let sessions = daemon_status(&daemon_socket).await;
    assert!(
        sessions.iter().any(|s| s == "s1"),
        "the daemon must keep the worker after the tab closes: {sessions:?}"
    );

    // Reattach: a new tab asks for the same session and gets the tail back.
    let (mut again, _) = tokio_tungstenite::connect_async(&url)
        .await
        .expect("reconnect");
    send_frame(&mut again, json!({ "op": "spawn", "session_id": "s1" })).await;
    let replay = read_until(&mut again, "daemon-reattach-ok").await;
    assert!(replay.contains("daemon-reattach-ok"), "replay: {replay}");

    let _ = daemon.start_kill();
}

#[cfg(unix)]
async fn send_frame(
    socket: &mut tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<TcpStream>>,
    value: serde_json::Value,
) {
    socket
        .send(Message::Text(value.to_string().into()))
        .await
        .unwrap();
}

#[cfg(unix)]
async fn read_until(
    socket: &mut tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<TcpStream>>,
    needle: &str,
) -> String {
    let mut seen = String::new();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        assert!(!remaining.is_zero(), "no {needle}; saw: {seen}");
        let message = tokio::time::timeout(remaining, socket.next())
            .await
            .expect("frame before timeout")
            .expect("socket open")
            .expect("decodable frame");
        let Message::Text(text) = message else {
            continue;
        };
        let frame: serde_json::Value = serde_json::from_str(&text).unwrap();
        if let Some(data) = frame
            .get("frame")
            .and_then(|f| f.get("data_b64"))
            .and_then(|d| d.as_str())
        {
            seen.push_str(&String::from_utf8_lossy(&decode_b64(data)));
            if seen.contains(needle) {
                return seen;
            }
        }
    }
}

#[tokio::test]
async fn browser_mode_serves_the_ui_and_runs_a_shell() {
    let server = Server::start().await;

    // The bundle is served with the serve-mode bootstrap injected.
    let (status, index) = http(server.port, "GET", "/", None).await;
    assert_eq!(status, 200);
    assert!(index.contains("__MUIS_SERVE__"), "index: {index:.200}");
    assert!(index.contains(&server.token));

    // Commands answer, and a wrong token is refused.
    let (status, body) = http(
        server.port,
        "POST",
        &format!("/rpc/ping?t={}", server.token),
        Some("{}"),
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(body.trim(), "\"pong\"");
    let (status, _) = http(server.port, "POST", "/rpc/ping?t=wrong", Some("{}")).await;
    assert_eq!(status, 401);

    // A real pty through the WebSocket, spawned by `muis-server --muis-worker`.
    let url = format!("ws://127.0.0.1:{}/ws?t={}", server.port, server.token);
    let (mut socket, _) = tokio_tungstenite::connect_async(url)
        .await
        .expect("ws connect");

    let spawn = serde_json::json!({
        "op": "spawn",
        "session_id": "s1",
    });
    socket
        .send(Message::Text(spawn.to_string().into()))
        .await
        .unwrap();

    // The spawn frame carries no shell, so drive the tab the way the UI does:
    // a `spawn` UiToWorker line with the shell and size.
    let ui_spawn = serde_json::json!({
        "type": "spawn",
        "pty_id": "t1",
        "shell": "/bin/sh",
        "cwd": "/tmp",
        "cols": 80,
        "rows": 24,
    });
    socket
        .send(Message::Text(
            serde_json::json!({ "op": "send", "session_id": "s1", "line": ui_spawn.to_string() })
                .to_string()
                .into(),
        ))
        .await
        .unwrap();

    let input = serde_json::json!({
        "type": "write",
        "pty_id": "t1",
        "data_b64": base64("printf 'muis-e2e-ok\\n'\n"),
    });
    socket
        .send(Message::Text(
            serde_json::json!({ "op": "send", "session_id": "s1", "line": input.to_string() })
                .to_string()
                .into(),
        ))
        .await
        .unwrap();

    let mut seen = String::new();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        assert!(!remaining.is_zero(), "no shell output; saw: {seen}");
        let message = tokio::time::timeout(remaining, socket.next())
            .await
            .expect("frame before timeout")
            .expect("socket open")
            .expect("decodable frame");
        let Message::Text(text) = message else {
            continue;
        };
        let frame: serde_json::Value = serde_json::from_str(&text).unwrap();
        if let Some(data) = frame
            .get("frame")
            .and_then(|f| f.get("data_b64"))
            .and_then(|d| d.as_str())
        {
            let bytes = decode_b64(data);
            seen.push_str(&String::from_utf8_lossy(&bytes));
            if seen.contains("muis-e2e-ok") {
                break;
            }
        }
    }
    assert!(seen.contains("muis-e2e-ok"), "shell output: {seen}");
}

fn base64(text: &str) -> String {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD.encode(text.as_bytes())
}

fn decode_b64(text: &str) -> Vec<u8> {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD
        .decode(text)
        .unwrap_or_default()
}
