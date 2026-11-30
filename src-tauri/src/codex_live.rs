//! Live Codex sync (beta): one shared `codex app-server` that a terminal pane
//! and Threads both attach to, so a conversation open in both stays in step
//! without restarting the pane's Codex after every thread turn.
//!
//! - The server listens on a loopback websocket on a random free port and
//!   only accepts clients that present a per-run capability token
//!   (`--ws-auth capability-token`). Panes get the token in their environment
//!   (`OPENTERM_CODEX_TOKEN`, see `pty_env`) and pass it with
//!   `codex resume <id> --remote <url> --remote-auth-token-env OPENTERM_CODEX_TOKEN`.
//! - Threads connect with a small websocket client (below) and speak the same
//!   JSON-RPC they speak over stdio; `agent_host` pumps the messages exactly
//!   like a process's stdout, journal included.
//! - It starts lazily, is restarted if it crashes (a few times a minute at
//!   most, on the same port so panes can reconnect) and ends with the app.
//! - Hooks run inside the server, not the pane, so they can't carry the pane's
//!   id. The server is started with a placeholder pane id instead and events
//!   are mapped back to the pane by conversation id (`bind`).
//! - A Codex without `app-server --listen`, capability-token auth or
//!   `--remote` makes `ensure` fail, and the caller keeps the old restart sync.

use std::collections::{HashMap, VecDeque};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{Shutdown, SocketAddr, TcpListener, TcpStream};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use base64::Engine as _;
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};

#[cfg(windows)]
use std::os::windows::process::CommandExt;
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

use crate::agent_host;

/// The pane environment variable that holds the server's token.
pub const TOKEN_ENV: &str = "OPENTERM_CODEX_TOKEN";
/// The pane id hooks fired inside the shared server report.
pub const HOOK_PANE: &str = "codex-live";

/// Crash restarts allowed per minute before giving up until the next `ensure`.
const MAX_RESTARTS: usize = 3;

fn token() -> &'static str {
    static T: OnceLock<String> = OnceLock::new();
    T.get_or_init(|| {
        let mut b = [0u8; 32];
        if getrandom::getrandom(&mut b).is_err() {
            // Never reached in practice; still unguessable enough for loopback.
            let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
            b[..16].copy_from_slice(&now.to_le_bytes());
            b[16..20].copy_from_slice(&std::process::id().to_le_bytes());
        }
        b.iter().map(|x| format!("{x:02x}")).collect()
    })
}

/// Environment every PTY gets, so a pane started before the server can still
/// attach to it later.
pub fn pty_env() -> (&'static str, String) {
    (TOKEN_ENV, token().to_string())
}

struct Server {
    child: Child,
    /// Held open, never written: a server whose stdin closes may take that as
    /// its cue to exit.
    _stdin: Option<ChildStdin>,
}

#[derive(Default)]
struct State {
    server: Option<Server>,
    port: Option<u16>,
    stopping: bool,
    restarts: VecDeque<Instant>,
    supervised: bool,
}

fn state() -> &'static Mutex<State> {
    static S: OnceLock<Mutex<State>> = OnceLock::new();
    S.get_or_init(Default::default)
}

fn stderr_tail() -> &'static Mutex<VecDeque<String>> {
    static E: OnceLock<Mutex<VecDeque<String>>> = OnceLock::new();
    E.get_or_init(Default::default)
}

#[derive(Serialize, Clone)]
struct LiveEvent {
    url: Option<String>,
}

fn url_of(port: u16) -> String {
    format!("ws://127.0.0.1:{port}")
}

/// Whether the installed Codex can do all of this. Asked once per run.
fn supported() -> bool {
    static S: OnceLock<bool> = OnceLock::new();
    *S.get_or_init(|| {
        let help = |args: &[&str]| -> String {
            let Some(cli) = agent_host::locate("codex") else { return String::new() };
            let mut cmd = Command::new(&cli.program);
            cmd.args(&cli.prefix).args(args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
            #[cfg(windows)]
            cmd.creation_flags(CREATE_NO_WINDOW);
            cmd.output().map(|o| String::from_utf8_lossy(&o.stdout).into_owned() + &String::from_utf8_lossy(&o.stderr)).unwrap_or_default()
        };
        let server = help(&["app-server", "--help"]);
        let resume = help(&["resume", "--help"]);
        server.contains("--listen")
            && server.contains("ws://")
            && server.contains("capability-token")
            && server.contains("--ws-token-file")
            && resume.contains("--remote")
            && resume.contains("--remote-auth-token-env")
    })
}

fn token_file(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?.join("codex-live");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let path = dir.join("token");
    std::fs::write(&path, token()).map_err(|e| e.to_string())?;
    Ok(path)
}

fn free_port() -> Option<u16> {
    TcpListener::bind(("127.0.0.1", 0)).ok()?.local_addr().ok().map(|a| a.port())
}

fn port_free(port: u16) -> bool {
    TcpListener::bind(("127.0.0.1", port)).is_ok()
}

fn reachable(port: u16) -> bool {
    TcpStream::connect_timeout(&SocketAddr::from(([127, 0, 0, 1], port)), Duration::from_millis(250)).is_ok()
}

/// Starts the server on `port` and waits until it accepts connections.
fn spawn_server(app: &AppHandle, port: u16) -> Result<Server, String> {
    spawn_server_with(port, &token_file(app)?)
}

fn spawn_server_with(port: u16, token_path: &std::path::Path) -> Result<Server, String> {
    let cli = agent_host::locate("codex").ok_or("Codex isn't installed")?;
    let mut cmd = Command::new(&cli.program);
    for k in agent_host::PARENT_AGENT_ENV {
        cmd.env_remove(k);
    }
    // Hooks fired in here report this placeholder pane; `bind` maps them.
    for (k, v) in crate::agent_hooks::pty_env(HOOK_PANE) {
        cmd.env(k, v);
    }
    cmd.env_remove(TOKEN_ENV);
    cmd.args(&cli.prefix)
        .args(["app-server", "--listen", &url_of(port), "--ws-auth", "capability-token", "--ws-token-file"])
        .arg(token_path)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    if let Some(home) = std::env::var_os("USERPROFILE") {
        cmd.current_dir(home);
    }
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);
    let mut child = cmd.spawn().map_err(|e| format!("Couldn't start the Codex server: {e}"))?;
    if let Some(err) = child.stderr.take() {
        std::thread::spawn(move || {
            for line in BufReader::new(err).lines().map_while(Result::ok) {
                let mut t = stderr_tail().lock().unwrap();
                t.push_back(line);
                while t.len() > 20 {
                    t.pop_front();
                }
            }
        });
    }
    let deadline = Instant::now() + Duration::from_secs(20);
    while Instant::now() < deadline {
        if reachable(port) {
            let stdin = child.stdin.take();
            return Ok(Server { child, _stdin: stdin });
        }
        if let Ok(Some(status)) = child.try_wait() {
            let tail = stderr_tail().lock().unwrap().iter().cloned().collect::<Vec<_>>().join("\n");
            return Err(format!("The Codex server exited ({status}): {tail}"));
        }
        std::thread::sleep(Duration::from_millis(60));
    }
    agent_host::kill_tree(&mut child);
    Err("The Codex server didn't start listening in time".into())
}

/// Starts the shared server if it isn't running. Returns its port.
pub fn ensure(app: &AppHandle) -> Result<u16, String> {
    if !supported() {
        return Err("This Codex doesn't support live sync".into());
    }
    let mut st = state().lock().unwrap();
    if st.stopping {
        return Err("OpenTerm is closing".into());
    }
    let port = st.port;
    if let (Some(srv), Some(port)) = (st.server.as_mut(), port) {
        if matches!(srv.child.try_wait(), Ok(None)) {
            return Ok(port);
        }
        st.server = None;
    }
    // The same port as before when possible, so panes can find it again.
    let port = st.port.filter(|p| port_free(*p)).or_else(free_port).ok_or("No free port")?;
    st.server = Some(spawn_server(app, port)?);
    st.port = Some(port);
    if !st.supervised {
        st.supervised = true;
        let app = app.clone();
        std::thread::spawn(move || supervise(app));
    }
    let _ = app.emit("codex-live", LiveEvent { url: Some(url_of(port)) });
    Ok(port)
}

/// Restarts the server when it dies on its own.
fn supervise(app: AppHandle) {
    loop {
        std::thread::sleep(Duration::from_millis(1000));
        let mut st = state().lock().unwrap();
        if st.stopping {
            return;
        }
        let died = match st.server.as_mut() {
            Some(s) => !matches!(s.child.try_wait(), Ok(None)),
            None => false,
        };
        if !died {
            continue;
        }
        st.server = None;
        let _ = app.emit("codex-live", LiveEvent { url: None });
        let now = Instant::now();
        while st.restarts.front().is_some_and(|t| now.duration_since(*t) > Duration::from_secs(60)) {
            st.restarts.pop_front();
        }
        if st.restarts.len() >= MAX_RESTARTS {
            continue;
        }
        st.restarts.push_back(now);
        let Some(port) = st.port.filter(|p| port_free(*p)).or_else(free_port) else { continue };
        if let Ok(server) = spawn_server(&app, port) {
            st.server = Some(server);
            st.port = Some(port);
            let _ = app.emit("codex-live", LiveEvent { url: Some(url_of(port)) });
        }
    }
}

/// Called on app exit.
pub fn shutdown() {
    let mut st = state().lock().unwrap();
    st.stopping = true;
    if let Some(mut s) = st.server.take() {
        agent_host::kill_tree(&mut s.child);
    }
}

/// The shared server's URL, starting it if needed. Errors mean "use the
/// restart sync": Codex is too old, missing, or the server won't start.
#[tauri::command]
pub async fn codex_live_server(app: AppHandle) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || ensure(&app).map(url_of))
        .await
        .map_err(|e| e.to_string())?
}

// ------------------------------------------------------------ hook mapping

fn bindings() -> &'static Mutex<HashMap<String, String>> {
    static B: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();
    B.get_or_init(Default::default)
}

/// The pane a conversation on the shared server is showing in.
pub fn pane_for_session(session_id: &str) -> Option<String> {
    bindings().lock().unwrap().get(session_id).cloned()
}

/// A pane now shows this conversation through the shared server: its hooks
/// (which fire in the server) count for that pane.
#[tauri::command]
pub fn codex_live_bind(session_id: String, pane_id: String) {
    let mut b = bindings().lock().unwrap();
    b.retain(|_, p| *p != pane_id);
    b.insert(session_id, pane_id);
}

#[tauri::command]
pub fn codex_live_unbind(pane_id: String) {
    bindings().lock().unwrap().retain(|_, p| *p != pane_id);
}

// ------------------------------------------------------------ websocket client
//
// Just enough RFC 6455 for one loopback peer: client handshake with the bearer
// token, masked text frames out, fragmented/unmasked frames in, ping → pong.

/// The write half, shared by the pump (pongs) and `agent_host_write`.
pub type WsWriter = std::sync::Arc<Mutex<TcpStream>>;

/// Connects a new client to the shared server (starting it if needed).
pub fn connect(app: &AppHandle) -> Result<(BufReader<TcpStream>, WsWriter), String> {
    connect_to(ensure(app)?)
}

fn connect_to(port: u16) -> Result<(BufReader<TcpStream>, WsWriter), String> {
    let mut s = TcpStream::connect_timeout(&SocketAddr::from(([127, 0, 0, 1], port)), Duration::from_secs(3))
        .map_err(|e| format!("Couldn't reach the Codex server: {e}"))?;
    let _ = s.set_nodelay(true);
    let mut key = [0u8; 16];
    let _ = getrandom::getrandom(&mut key);
    let key = base64::engine::general_purpose::STANDARD.encode(key);
    let req = format!(
        "GET / HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\nAuthorization: Bearer {}\r\n\r\n",
        token()
    );
    s.set_read_timeout(Some(Duration::from_secs(5))).map_err(|e| e.to_string())?;
    s.write_all(req.as_bytes()).map_err(|e| e.to_string())?;
    let mut r = BufReader::new(s.try_clone().map_err(|e| e.to_string())?);
    let mut status = String::new();
    r.read_line(&mut status).map_err(|e| format!("The Codex server didn't answer: {e}"))?;
    if !status.split_whitespace().nth(1).is_some_and(|c| c == "101") {
        return Err(format!("The Codex server refused the connection: {}", status.trim()));
    }
    loop {
        let mut line = String::new();
        if r.read_line(&mut line).map_err(|e| e.to_string())? == 0 {
            return Err("The Codex server closed the connection".into());
        }
        if line.trim().is_empty() {
            break;
        }
    }
    s.set_read_timeout(None).map_err(|e| e.to_string())?;
    Ok((r, std::sync::Arc::new(Mutex::new(s))))
}

/// Writes one masked frame.
pub fn write_frame(w: &mut TcpStream, op: u8, data: &[u8]) -> std::io::Result<()> {
    let mut f = Vec::with_capacity(data.len() + 14);
    f.push(0x80 | op);
    let len = data.len();
    if len < 126 {
        f.push(0x80 | len as u8);
    } else if len <= 0xFFFF {
        f.push(0x80 | 126);
        f.extend_from_slice(&(len as u16).to_be_bytes());
    } else {
        f.push(0x80 | 127);
        f.extend_from_slice(&(len as u64).to_be_bytes());
    }
    let mut mask = [0u8; 4];
    let _ = getrandom::getrandom(&mut mask);
    f.extend_from_slice(&mask);
    f.extend(data.iter().enumerate().map(|(i, b)| b ^ mask[i % 4]));
    w.write_all(&f)?;
    w.flush()
}

pub fn send_text(w: &WsWriter, text: &str) -> std::io::Result<()> {
    write_frame(&mut w.lock().unwrap(), 0x1, text.as_bytes())
}

pub fn close(w: &WsWriter) {
    let mut s = w.lock().unwrap();
    let _ = write_frame(&mut s, 0x8, &[]);
    let _ = s.shutdown(Shutdown::Both);
}

/// Reads one whole message. `None` once the server closed the connection.
pub fn read_message(r: &mut impl Read, w: &WsWriter) -> std::io::Result<Option<Vec<u8>>> {
    let mut msg = Vec::new();
    loop {
        let mut h = [0u8; 2];
        match r.read_exact(&mut h) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(None),
            Err(e) => return Err(e),
        }
        let fin = h[0] & 0x80 != 0;
        let op = h[0] & 0x0f;
        let masked = h[1] & 0x80 != 0;
        let mut len = (h[1] & 0x7f) as u64;
        if len == 126 {
            let mut b = [0u8; 2];
            r.read_exact(&mut b)?;
            len = u16::from_be_bytes(b) as u64;
        } else if len == 127 {
            let mut b = [0u8; 8];
            r.read_exact(&mut b)?;
            len = u64::from_be_bytes(b);
        }
        if len > 512 * 1024 * 1024 {
            return Err(std::io::Error::new(std::io::ErrorKind::InvalidData, "frame too large"));
        }
        let mut mask = [0u8; 4];
        if masked {
            r.read_exact(&mut mask)?;
        }
        let mut data = vec![0u8; len as usize];
        r.read_exact(&mut data)?;
        if masked {
            for (i, b) in data.iter_mut().enumerate() {
                *b ^= mask[i % 4];
            }
        }
        match op {
            0x8 => return Ok(None),
            0x9 => {
                let mut s = w.lock().unwrap();
                write_frame(&mut s, 0xA, &data)?;
            }
            0x0..=0x2 => {
                msg.extend_from_slice(&data);
                if fin {
                    return Ok(Some(msg));
                }
            }
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Against the installed Codex: `cargo test codex_live -- --ignored`.
    /// Starts a real shared server, checks a client without the token is
    /// turned away, and runs the JSON-RPC handshake over our client.
    #[test]
    #[ignore]
    fn real_codex_server_handshake() {
        assert!(supported(), "this Codex lacks --listen/--remote");
        let dir = std::env::temp_dir().join(format!("ot-codex-live-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let tok = dir.join("token");
        std::fs::write(&tok, token()).unwrap();
        // A throwaway Codex home: nothing of the user's is read or written.
        std::env::set_var("CODEX_HOME", &dir);
        let port = free_port().unwrap();
        let mut srv = spawn_server_with(port, &tok).unwrap();
        // No token: refused at the upgrade.
        let mut raw = TcpStream::connect(("127.0.0.1", port)).unwrap();
        let upgrade = format!("GET / HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n");
        raw.write_all(upgrade.as_bytes()).unwrap();
        let mut status = String::new();
        BufReader::new(raw).read_line(&mut status).unwrap();
        assert!(status.contains("401"), "{status}");
        // With it: the JSON-RPC handshake works over our client.
        let (mut r, w) = connect_to(port).unwrap();
        // Notifications can come first; skip to the reply.
        let mut reply_to = |id: u32| loop {
            let m = String::from_utf8(read_message(&mut r, &w).unwrap().unwrap()).unwrap();
            if m.contains(&format!("\"id\":{id},")) {
                break m;
            }
        };
        send_text(&w, r#"{"id":1,"method":"initialize","params":{"clientInfo":{"name":"openterm-test","version":"1"},"capabilities":null}}"#).unwrap();
        assert!(reply_to(1).contains("result"));
        send_text(&w, r#"{"method":"initialized"}"#).unwrap();
        send_text(&w, r#"{"id":2,"method":"thread/loaded/list","params":{}}"#).unwrap();
        assert!(reply_to(2).contains("result"));
        close(&w);
        agent_host::kill_tree(&mut srv.child);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn frames_round_trip_through_the_reader() {
        // A server frame (unmasked) of each length class, plus a ping.
        let l = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = l.local_addr().unwrap().port();
        let client = TcpStream::connect(("127.0.0.1", port)).unwrap();
        let (mut srv, _) = l.accept().unwrap();
        let w: WsWriter = std::sync::Arc::new(Mutex::new(client.try_clone().unwrap()));
        let mut frames = Vec::new();
        for n in [5usize, 300, 70_000] {
            let body = vec![b'x'; n];
            frames.push(0x81u8);
            if n < 126 {
                frames.push(n as u8);
            } else if n <= 0xFFFF {
                frames.push(126);
                frames.extend_from_slice(&(n as u16).to_be_bytes());
            } else {
                frames.push(127);
                frames.extend_from_slice(&(n as u64).to_be_bytes());
            }
            frames.extend_from_slice(&body);
        }
        frames.extend_from_slice(&[0x89, 0x00]); // ping
        frames.extend_from_slice(&[0x01, 0x02, b'a', b'b', 0x80, 0x01, b'c']); // fragmented "abc"
        frames.extend_from_slice(&[0x88, 0x00]);
        srv.write_all(&frames).unwrap();
        let mut r = BufReader::new(client);
        for n in [5usize, 300, 70_000] {
            assert_eq!(read_message(&mut r, &w).unwrap().unwrap().len(), n);
        }
        assert_eq!(read_message(&mut r, &w).unwrap().unwrap(), b"abc");
        assert!(read_message(&mut r, &w).unwrap().is_none());
        // The ping was answered with a masked pong.
        let mut pong = [0u8; 6];
        srv.read_exact(&mut pong).unwrap();
        assert_eq!(pong[0], 0x8A);
        assert_eq!(pong[1], 0x80);
    }
}
