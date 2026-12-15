//! Local control API for the Elgato Stream Deck plugin (and scripts), port of src/plugins/stream-deck-api:
//! loopback only, browser origins refused, a bearer token on every route except the pairing handshake, and
//! one-click pairing in which the user approves the device in the app and the client then collects the token
//! exactly once with its secret poll key. The routes and payloads match server.ts so the same Stream Deck plugin
//! works with both builds.

use crate::settings::SettingsStore;
use crate::state::{now_ms, AppSharedState, PairPrompt, SettingValue};
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{DefaultBodyLimit, Request, State};
use axum::http::{HeaderMap, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Json, Response};
use axum::routing::{get, post};
use axum::Router;
use parking_lot::Mutex;
use rand::Rng;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};

pub const PLUGIN_ID: &str = "stream-deck-api";
pub const DEFAULT_PORT: u16 = 26538;
pub const PLUGIN_DOWNLOAD_URL: &str =
    "https://github.com/Kyszi/YTM/releases/latest/download/com.ytmdesktop.streamdeck.streamDeckPlugin";
const API_PREFIX: &str = "/api/v1";
const MAX_BODY_BYTES: usize = 16 * 1024;

// ------------------------------------------------------------------ pairing (port of pairing.ts)
pub const PENDING_TTL_MS: u64 = 60_000;
pub const ARM_TTL_MS: u64 = 120_000;
const WINDOW_MS: u64 = 60_000;
const MAX_REQUESTS_PER_WINDOW: usize = 6;
const COOLDOWN_AFTER_DENY_MS: u64 = 5_000;
const LOCKOUT_AFTER_DENIALS: u32 = 3;
const LOCKOUT_MS: u64 = 60_000;

#[derive(Clone, Copy, Debug, PartialEq)]
enum PendingState {
    Pending,
    Approved,
    Denied,
}

struct Pending {
    id: String,
    poll_key: String,
    state: PendingState,
    token: Option<String>,
    expires_at: u64,
}

#[derive(Debug, PartialEq)]
pub enum PairRequest {
    /// The API needs no token: nothing to pair.
    Open,
    Started { id: String, poll_key: String, code: String, client: String, auto_approved: bool },
    Refused(StatusCode, &'static str),
}

#[derive(Debug, PartialEq)]
pub enum PairStatus {
    Pending,
    Approved(String),
    Denied,
    Expired,
}

/// Pairing state machine; the clock is passed in (epoch ms) so it can be unit-tested.
#[derive(Default)]
pub struct Pairing {
    pending: Option<Pending>,
    armed_until: u64,
    recent: Vec<u64>,
    denials: u32,
    blocked_until: u64,
}

fn random_hex(bytes: usize) -> String {
    let mut rng = rand::thread_rng();
    (0..bytes).map(|_| format!("{:02x}", rng.gen::<u8>())).collect()
}

/// Display name only: letters, digits and a few separators, never markup or control characters.
pub fn clean_client_name(raw: Option<&str>) -> String {
    let filtered: String = raw
        .unwrap_or_default()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, ' ' | '.' | '_' | '(' | ')' | '-'))
        .collect();
    let text: String = filtered.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(40).collect();
    let text = text.trim().to_string();
    if text.is_empty() {
        "A local app".into()
    } else {
        text
    }
}

/// Constant-time comparison (the length is not secret).
pub fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b) {
        diff |= std::hint::black_box(x ^ y);
    }
    diff == 0
}

impl Pairing {
    pub fn arm(&mut self, now: u64) -> u64 {
        self.armed_until = now + ARM_TTL_MS;
        self.armed_until
    }

    pub fn armed_until(&self, now: u64) -> u64 {
        if now < self.armed_until {
            self.armed_until
        } else {
            0
        }
    }

    fn expire(&mut self, now: u64) {
        if self.pending.as_ref().is_some_and(|p| p.state == PendingState::Pending && now >= p.expires_at) {
            self.pending = None;
        }
    }

    pub fn is_pending(&mut self, now: u64) -> bool {
        self.expire(now);
        self.pending.as_ref().is_some_and(|p| p.state == PendingState::Pending)
    }

    pub fn request(&mut self, client: Option<&str>, token: Option<&str>, now: u64) -> PairRequest {
        let Some(token) = token else { return PairRequest::Open };
        self.expire(now);
        if now < self.blocked_until {
            return PairRequest::Refused(StatusCode::TOO_MANY_REQUESTS, "Too many declined requests. Try again in a minute.");
        }
        self.recent.retain(|t| now.saturating_sub(*t) < WINDOW_MS);
        if self.recent.len() >= MAX_REQUESTS_PER_WINDOW {
            return PairRequest::Refused(StatusCode::TOO_MANY_REQUESTS, "Too many pairing requests. Try again in a minute.");
        }
        if self.pending.as_ref().is_some_and(|p| p.state == PendingState::Pending) {
            return PairRequest::Refused(StatusCode::CONFLICT, "A pairing request is already waiting for confirmation in YTM Desktop.");
        }
        self.recent.push(now);
        let id = random_hex(12);
        let poll_key = random_hex(24);
        let code = rand::thread_rng().gen_range(1000..10000).to_string();
        self.pending = Some(Pending {
            id: id.clone(),
            poll_key: poll_key.clone(),
            state: PendingState::Pending,
            token: None,
            expires_at: now + PENDING_TTL_MS,
        });
        let auto_approved = self.armed_until(now) > 0;
        if auto_approved {
            self.armed_until = 0;
            self.settle(&id, true, Some(token), now);
        }
        PairRequest::Started { id, poll_key, code, client: clean_client_name(client), auto_approved }
    }

    /// The user's answer (or a timeout). Late answers and answers for another request are ignored.
    pub fn settle(&mut self, id: &str, allowed: bool, token: Option<&str>, now: u64) {
        let Some(p) = self.pending.as_mut().filter(|p| p.id == id && p.state == PendingState::Pending) else { return };
        if now >= p.expires_at {
            self.pending = None;
            return;
        }
        if allowed {
            p.state = PendingState::Approved;
            p.token = token.map(str::to_string);
            self.denials = 0;
        } else {
            p.state = PendingState::Denied;
            self.denials += 1;
            self.blocked_until = now + if self.denials >= LOCKOUT_AFTER_DENIALS { LOCKOUT_MS } else { COOLDOWN_AFTER_DENY_MS };
        }
    }

    /// Only the holder of the poll key can read the outcome; the token is handed out once.
    pub fn status(&mut self, id: Option<&str>, poll_key: &str, now: u64) -> Option<PairStatus> {
        self.expire(now);
        let p = self.pending.as_ref()?;
        if id != Some(p.id.as_str()) || !ct_eq(poll_key.as_bytes(), p.poll_key.as_bytes()) {
            return None;
        }
        if p.state == PendingState::Pending {
            return Some(PairStatus::Pending);
        }
        let p = self.pending.take()?;
        Some(match (p.state, p.token) {
            (PendingState::Denied, _) => PairStatus::Denied,
            (_, Some(token)) => PairStatus::Approved(token),
            _ => PairStatus::Expired,
        })
    }

    pub fn reset(&mut self) {
        self.pending = None;
        self.armed_until = 0;
    }
}

// ------------------------------------------------------------------ server state

#[derive(Clone, Debug, Default, PartialEq)]
struct ServerConfig {
    enabled: bool,
    port: f64,
    token: Option<String>,
}

#[derive(Clone, Debug, Default)]
struct RunStatus {
    port: Option<u16>,
    error: Option<String>,
}

struct Running {
    stop: tokio::sync::watch::Sender<bool>,
    task: tauri::async_runtime::JoinHandle<()>,
}

pub struct StreamDeckServerState {
    pub shared: Arc<AppSharedState>,
    pub settings: Arc<SettingsStore>,
    pub app: AppHandle,
    pub ws_clients: AtomicUsize,
    pairing: Mutex<Pairing>,
    run: Mutex<RunStatus>,
    applied: Mutex<Option<ServerConfig>>,
    server: tokio::sync::Mutex<Option<Running>>,
}

impl StreamDeckServerState {
    pub fn new(shared: Arc<AppSharedState>, settings: Arc<SettingsStore>, app: AppHandle) -> Arc<Self> {
        Arc::new(Self {
            shared,
            settings,
            app,
            ws_clients: AtomicUsize::new(0),
            pairing: Mutex::new(Pairing::default()),
            run: Mutex::new(RunStatus::default()),
            applied: Mutex::new(None),
            server: tokio::sync::Mutex::new(None),
        })
    }

    /// Status for the Settings card (same keys as the Electron plugin).
    pub fn status_map(&self) -> HashMap<String, SettingValue> {
        let now = now_ms();
        let run = self.run.lock().clone();
        let mut pairing = self.pairing.lock();
        let armed = pairing.armed_until(now);
        let mut m = HashMap::new();
        if let Some(err) = run.error {
            m.insert("running".into(), SettingValue::Bool(false));
            m.insert("error".into(), SettingValue::String(err));
            return m;
        }
        m.insert("running".into(), SettingValue::Bool(run.port.is_some()));
        m.insert("clients".into(), SettingValue::Number(self.ws_clients.load(Ordering::Relaxed) as f64));
        if let Some(port) = run.port {
            m.insert("port".into(), SettingValue::Number(f64::from(port)));
            m.insert("address".into(), SettingValue::String(format!("127.0.0.1:{port}")));
        }
        let label = if pairing.is_pending(now) {
            "waiting for your approval"
        } else if armed > 0 {
            "ready to pair"
        } else {
            "idle"
        };
        m.insert("pairing".into(), SettingValue::String(label.into()));
        m.insert("armedUntil".into(), SettingValue::Number(armed as f64));
        m
    }

    /// "Connect Stream Deck": the next pairing request within two minutes needs no second prompt.
    pub fn arm(self: &Arc<Self>) {
        self.pairing.lock().arm(now_ms());
        self.changed();
        let me = self.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_millis(ARM_TTL_MS + 100)).await;
            me.changed(); // the "ready to pair" state ran out
        });
    }

    /// "Regenerate token": every paired device is disconnected (the server restarts with the new token).
    pub fn regenerate(self: &Arc<Self>) {
        self.pairing.lock().reset();
        let patch = HashMap::from([
            ("token".to_string(), SettingValue::String(new_token())),
            ("requireToken".to_string(), SettingValue::Bool(true)),
        ]);
        self.settings.set_plugin(PLUGIN_ID, None, Some(patch));
        self.restart();
    }

    fn changed(&self) {
        crate::commands::emit_plugins_changed(&self.app);
    }

    fn config(&self) -> ServerConfig {
        let rec = self.settings.get_plugin(PLUGIN_ID);
        let map = rec.settings.unwrap_or_default();
        let port = match map.get("port") {
            Some(SettingValue::Number(n)) => *n,
            _ => f64::from(DEFAULT_PORT),
        };
        ServerConfig { enabled: rec.enabled.unwrap_or(true), port, token: effective_token(&self.settings) }
    }

    /// (Re)starts the server when its configuration (enabled, port, token) changed since it was last applied.
    /// Restarts are serialized and graceful: WebSocket clients are closed and the old listener is released first.
    pub fn restart(self: &Arc<Self>) {
        let me = self.clone();
        tauri::async_runtime::spawn(async move {
            let mut server = me.server.lock().await;
            ensure_token(&me.settings);
            let config = me.config();
            if me.applied.lock().as_ref() == Some(&config) {
                return;
            }
            if let Some(old) = server.take() {
                let _ = old.stop.send(true);
                let mut task = old.task;
                if tokio::time::timeout(Duration::from_secs(3), &mut task).await.is_err() {
                    task.abort();
                }
            }
            // A request made against the old token must never be answered with the new one.
            me.pairing.lock().reset();
            *me.run.lock() = RunStatus::default();
            *me.applied.lock() = Some(config.clone());
            if config.enabled {
                match start(&me, config.port).await {
                    Ok(running) => *server = Some(running),
                    Err(message) => me.run.lock().error = Some(message),
                }
            }
            drop(server);
            me.changed();
        });
    }
}

fn new_token() -> String {
    random_hex(18)
}

/// requireToken (default on) with no token yet: generate one, as Electron does on first start.
fn ensure_token(settings: &SettingsStore) {
    let map = settings.get_plugin(PLUGIN_ID).settings.unwrap_or_default();
    let require = !matches!(map.get("requireToken"), Some(SettingValue::Bool(false)));
    let has = matches!(map.get("token"), Some(SettingValue::String(s)) if !s.is_empty());
    if require && !has {
        settings.set_plugin(PLUGIN_ID, None, Some(HashMap::from([("token".to_string(), SettingValue::String(new_token()))])));
    }
}

/// The token every request needs, or None when "Require bearer token" is off.
fn effective_token(settings: &SettingsStore) -> Option<String> {
    let map = settings.get_plugin(PLUGIN_ID).settings.unwrap_or_default();
    if matches!(map.get("requireToken"), Some(SettingValue::Bool(false))) {
        return None;
    }
    match map.get("token") {
        Some(SettingValue::String(s)) if !s.is_empty() => Some(s.clone()),
        _ => None,
    }
}

pub fn valid_port(port: f64) -> Option<u16> {
    (port.fract() == 0.0 && (1024.0..=65535.0).contains(&port)).then_some(port as u16)
}

async fn start(st: &Arc<StreamDeckServerState>, port: f64) -> Result<Running, String> {
    let port = valid_port(port).ok_or_else(|| "Port must be a whole number between 1024 and 65535".to_string())?;
    let listener = tokio::net::TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], port)))
        .await
        .map_err(|e| {
            if e.kind() == std::io::ErrorKind::AddrInUse {
                format!("Port {port} is already in use")
            } else {
                format!("Could not start the API on port {port}: {e}")
            }
        })?;
    let (stop, stop_rx) = tokio::sync::watch::channel(false);
    let router = router(st.clone(), stop_rx.clone());
    let mut shutdown = stop_rx;
    let task = tauri::async_runtime::spawn(async move {
        let _ = axum::serve(listener, router)
            .with_graceful_shutdown(async move {
                let _ = shutdown.wait_for(|stop| *stop).await;
            })
            .await;
    });
    st.run.lock().port = Some(port);
    Ok(Running { stop, task })
}

// ------------------------------------------------------------------ access control

type ApiError = (StatusCode, Json<Value>);

fn api_error(status: StatusCode, message: &str) -> ApiError {
    (status, Json(json!({ "error": message })))
}

fn hostname_of(host: &str) -> String {
    // Strip the port, keep IPv6 brackets intact.
    let h = match host.rfind(':') {
        Some(i) if !host[i + 1..].is_empty() && host[i + 1..].bytes().all(|b| b.is_ascii_digit()) => &host[..i],
        _ => host,
    };
    h.to_ascii_lowercase()
}

fn query_param(query: Option<&str>, name: &str) -> Option<String> {
    query?.split('&').find_map(|pair| {
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        (k == name).then(|| urlencoding::decode(&v.replace('+', " ")).map(|s| s.into_owned()).unwrap_or_default())
    })
}

/// Loopback Host header (blocks DNS rebinding), no browser Origin, and the bearer token (header or ?token=)
/// unless the route is part of the pairing handshake. Mirrors checkAccess in server.ts.
pub fn check_access(headers: &HeaderMap, query: Option<&str>, token: Option<&str>, needs_token: bool) -> Result<(), ApiError> {
    let host = headers.get("host").and_then(|v| v.to_str().ok()).map(hostname_of).unwrap_or_default();
    if !matches!(host.as_str(), "127.0.0.1" | "localhost" | "[::1]") {
        return Err(api_error(StatusCode::FORBIDDEN, "Forbidden host"));
    }
    if headers.contains_key("origin") {
        return Err(api_error(StatusCode::FORBIDDEN, "Browser origins are not allowed"));
    }
    if let (Some(expected), true) = (token, needs_token) {
        let bearer = headers
            .get("authorization")
            .and_then(|v| v.to_str().ok())
            .filter(|s| s.len() >= 7 && s[..7].eq_ignore_ascii_case("bearer "))
            .map(|s| s[7..].trim().to_string());
        let given = bearer.or_else(|| query_param(query, "token"));
        if !given.is_some_and(|g| ct_eq(g.as_bytes(), expected.as_bytes())) {
            return Err(api_error(StatusCode::UNAUTHORIZED, "Missing or invalid bearer token"));
        }
    }
    Ok(())
}

fn is_public_route(path: &str) -> bool {
    matches!(
        path.strip_prefix(API_PREFIX),
        Some("/pair/request" | "/pair/status" | "/pair/ready")
    )
}

async fn guard(State(st): State<Arc<StreamDeckServerState>>, req: Request, next: Next) -> Response {
    let token = effective_token(&st.settings);
    let uri = req.uri();
    if let Err(e) = check_access(req.headers(), uri.query(), token.as_deref(), !is_public_route(uri.path())) {
        return e.into_response();
    }
    next.run(req).await
}

// ------------------------------------------------------------------ handlers

pub fn exec_ytm_command(app: &AppHandle, cmd_json: Value) {
    if let Some(wv) = app.get_webview("ytm") {
        let js = format!("window.__ytmdExec && window.__ytmdExec({});", cmd_json);
        let _ = wv.eval(&js);
    }
}

fn body_json(body: &[u8]) -> Value {
    serde_json::from_slice(body).unwrap_or(Value::Null)
}

/// Runs a page command and answers `{ ok, state }` with the state the page reports right after it (or the
/// current one when the page is slow), like server.ts.
async fn run_and_respond(st: &StreamDeckServerState, cmd: Value) -> Json<Value> {
    let mut rx = st.shared.player_tx.subscribe();
    exec_ytm_command(&st.app, cmd);
    let _ = tokio::time::timeout(Duration::from_millis(350), rx.recv()).await;
    let state = st.shared.player.read().clone();
    Json(json!({ "ok": true, "state": state }))
}

async fn handle_root(State(st): State<Arc<StreamDeckServerState>>) -> Json<Value> {
    Json(json!({
        "name": "ytm-desktop",
        "version": env!("CARGO_PKG_VERSION"),
        "provider": "youtube-music",
        "clients": st.ws_clients.load(Ordering::Relaxed)
    }))
}

async fn handle_health(State(st): State<Arc<StreamDeckServerState>>) -> Json<Value> {
    Json(json!({
        "ok": true,
        "version": env!("CARGO_PKG_VERSION"),
        "clients": st.ws_clients.load(Ordering::Relaxed)
    }))
}

async fn handle_state(State(st): State<Arc<StreamDeckServerState>>) -> Json<Value> {
    Json(json!(st.shared.player.read().clone()))
}

async fn simple(st: Arc<StreamDeckServerState>, cmd_type: &'static str) -> Json<Value> {
    let cmd = match cmd_type {
        "toggle-mute" => json!({ "type": if st.shared.player.read().is_muted { "unmute" } else { "mute" } }),
        other => json!({ "type": other }),
    };
    run_and_respond(&st, cmd).await
}

fn parse_number(v: Option<&Value>) -> Option<f64> {
    match v? {
        Value::Number(n) => n.as_f64(),
        Value::String(s) if !s.trim().is_empty() => s.trim().parse().ok(),
        _ => None,
    }
    .filter(|n: &f64| n.is_finite())
}

async fn handle_volume(State(st): State<Arc<StreamDeckServerState>>, body: axum::body::Bytes) -> Result<Json<Value>, ApiError> {
    let vol = parse_number(body_json(&body).get("volume"))
        .filter(|v| (0.0..=100.0).contains(v))
        .ok_or_else(|| api_error(StatusCode::BAD_REQUEST, "\"volume\" must be a number between 0 and 100"))?;
    Ok(run_and_respond(&st, json!({ "type": "setVolume", "volume": vol.round() })).await)
}

/// A step of 1..=100 (default 5), as parseStep in src/shared/volume.ts.
fn parse_step(body: &Value) -> Result<f64, ApiError> {
    match body.get("step") {
        None | Some(Value::Null) => Ok(5.0),
        v => parse_number(v)
            .map(f64::round)
            .filter(|s| (1.0..=100.0).contains(s))
            .ok_or_else(|| api_error(StatusCode::BAD_REQUEST, "\"step\" must be a number between 1 and 100")),
    }
}

async fn handle_volume_step(st: Arc<StreamDeckServerState>, body: axum::body::Bytes, up: bool) -> Result<Json<Value>, ApiError> {
    let step = parse_step(&body_json(&body))?;
    let cur = f64::from(st.shared.player.read().volume);
    let next = if up { cur + step } else { cur - step }.clamp(0.0, 100.0);
    Ok(run_and_respond(&st, json!({ "type": "setVolume", "volume": next })).await)
}

async fn handle_seek(State(st): State<Arc<StreamDeckServerState>>, body: axum::body::Bytes) -> Result<Json<Value>, ApiError> {
    let time = match body_json(&body).get("time") {
        Some(Value::Number(n)) => n.as_f64().filter(|t| t.is_finite() && (0.0..=86_400.0).contains(t)),
        _ => None,
    }
    .ok_or_else(|| api_error(StatusCode::BAD_REQUEST, "\"time\" must be seconds between 0 and 86400"))?;
    Ok(run_and_respond(&st, json!({ "type": "seek", "time": time })).await)
}

fn plugin_enabled(settings: &SettingsStore, id: &str) -> bool {
    let default = crate::plugins::builtin_metas().into_iter().find(|m| m.id == id).is_some_and(|m| m.default_enabled);
    settings.get_plugin(id).enabled.unwrap_or(default)
}

async fn handle_lyrics_toggle(State(st): State<Arc<StreamDeckServerState>>) -> Result<Json<Value>, ApiError> {
    if !plugin_enabled(&st.settings, "lyrics") {
        return Err(api_error(StatusCode::NOT_FOUND, "The Live Lyrics plugin is turned off"));
    }
    let app = st.app.clone();
    // Opening the lyrics view creates a webview: never on the main thread, as the bar actions do.
    let _ = tauri::async_runtime::spawn_blocking(move || {
        if let Some(ctx) = app.try_state::<crate::commands::BackendCtx>() {
            crate::commands::lyrics_toggle(app.clone(), ctx);
        }
    })
    .await;
    let state = st.shared.player.read().clone();
    Ok(Json(json!({ "ok": true, "state": state })))
}

async fn handle_playlists() -> ApiError {
    api_error(StatusCode::NOT_FOUND, "Playlists are not available")
}

/// The whitelist of server.ts ALLOWED_COMMANDS.
pub fn is_allowed_command(id: &str) -> bool {
    const SLEEP: &[&str] = &["5", "10", "15", "30", "45", "60", "90", "120", "track"];
    let slug = |s: &str| (1..=30).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-');
    if let Some(p) = id.strip_prefix("eq:preset:").or_else(|| id.strip_prefix("eq:toggle:")) {
        return slug(p);
    }
    if let Some(d) = id.strip_prefix("sleep:start:").or_else(|| id.strip_prefix("sleep:toggle:")) {
        return SLEEP.contains(&d);
    }
    matches!(id, "sleep:cancel" | "app:mini-player" | "playback:shuffle" | "playback:repeat")
}

fn extras(st: &StreamDeckServerState) -> Value {
    let Some(ctx) = st.app.try_state::<crate::commands::BackendCtx>() else { return json!({}) };
    let eq = st.settings.get_plugin(crate::plugins::equalizer::PLUGIN_ID);
    let preset = match eq.settings.as_ref().and_then(|m| m.get("preset")) {
        Some(SettingValue::String(s)) => s.clone(),
        _ => "flat".into(),
    };
    let sleep = ctx.sleep_timer.status();
    json!({
        "eq": { "enabled": eq.enabled.unwrap_or(false), "preset": preset },
        "sleep": { "active": sleep.active, "remaining": sleep.remaining_label() },
        "mini": { "visible": st.app.get_webview_window("mini").is_some() }
    })
}

async fn handle_extras(State(st): State<Arc<StreamDeckServerState>>) -> Json<Value> {
    Json(extras(&st))
}

async fn handle_command(State(st): State<Arc<StreamDeckServerState>>, body: axum::body::Bytes) -> Result<Json<Value>, ApiError> {
    let body = body_json(&body);
    let id = body.get("id").and_then(Value::as_str).filter(|id| is_allowed_command(id));
    let Some(id) = id.map(str::to_string) else {
        return Err(api_error(StatusCode::BAD_REQUEST, "Unknown command"));
    };
    let app = st.app.clone();
    let ran = tauri::async_runtime::spawn_blocking(move || crate::commands::run_app_command(&app, &id))
        .await
        .unwrap_or(false);
    if !ran {
        return Err(api_error(StatusCode::NOT_FOUND, "That command is not available"));
    }
    Ok(Json(json!({ "ok": true, "extras": extras(&st) })))
}

async fn handle_pair_ready(State(st): State<Arc<StreamDeckServerState>>) -> Json<Value> {
    let armed = st.pairing.lock().armed_until(now_ms()) > 0;
    Json(json!({ "armed": armed, "tokenRequired": effective_token(&st.settings).is_some() }))
}

struct PendingPair<'a> {
    shared: &'a AppSharedState,
    id: String,
    app: Option<&'a AppHandle>,
}

impl<'a> PendingPair<'a> {
    fn start(shared: &'a AppSharedState, prompt: PairPrompt) -> (Self, tokio::sync::oneshot::Receiver<bool>) {
        let (tx, rx) = tokio::sync::oneshot::channel();
        let id = prompt.id.clone();
        let mut pending = shared.pending_pair_prompt.write();
        *pending = Some(prompt);
        *shared.current_popover.write() = Some("pair".into());
        shared.pair_responders.lock().insert(id.clone(), tx);
        (Self { shared, id, app: None }, rx)
    }
}

impl Drop for PendingPair<'_> {
    fn drop(&mut self) {
        if finish_pair(self.shared, &self.id, false) {
            if let Some(w) = self.app.and_then(|app| app.get_window("main")) {
                crate::windows::layout_children(&w, self.shared);
            }
        }
    }
}

pub fn finish_pair(shared: &AppSharedState, id: &str, allow: bool) -> bool {
    let mut pending = shared.pending_pair_prompt.write();
    let matches = pending.as_ref().is_some_and(|p| p.id == id);
    if matches {
        *pending = None;
        let mut popover = shared.current_popover.write();
        if popover.as_deref() == Some("pair") {
            *popover = None;
        }
    }
    if let Some(tx) = shared.pair_responders.lock().remove(id) {
        let _ = tx.send(matches && allow);
    }
    matches
}

/// Shows the consent prompt and settles the pairing with the answer (Deny on timeout or close).
async fn ask_user(st: Arc<StreamDeckServerState>, id: String, client: String, code: String) {
    let (mut guard, rx) = PendingPair::start(&st.shared, PairPrompt { id: id.clone(), client, code });
    guard.app = Some(&st.app);
    let app = st.app.clone();
    let shared = st.shared.clone();
    // Creating the popover webview must not happen on the main thread.
    let _ = tauri::async_runtime::spawn_blocking(move || {
        if let Some(w) = app.get_window("main") {
            crate::windows::layout_children(&w, &shared);
        }
        let _ = app.emit("popover:show", "pair");
    })
    .await;
    let allowed = tokio::time::timeout(Duration::from_millis(PENDING_TTL_MS), rx)
        .await
        .ok()
        .and_then(|r| r.ok())
        .unwrap_or(false);
    drop(guard);
    let token = effective_token(&st.settings);
    st.pairing.lock().settle(&id, allowed, token.as_deref(), now_ms());
    st.changed();
}

async fn handle_pair_request(State(st): State<Arc<StreamDeckServerState>>, body: axum::body::Bytes) -> Result<Json<Value>, ApiError> {
    let body = body_json(&body);
    let token = effective_token(&st.settings);
    let result = st.pairing.lock().request(body.get("client").and_then(Value::as_str), token.as_deref(), now_ms());
    match result {
        PairRequest::Open => Ok(Json(json!({ "tokenRequired": false }))),
        PairRequest::Refused(status, message) => Err(api_error(status, message)),
        PairRequest::Started { id, poll_key, code, client, auto_approved } => {
            if !auto_approved {
                tauri::async_runtime::spawn(ask_user(st.clone(), id.clone(), client, code.clone()));
            }
            st.changed();
            Ok(Json(json!({
                "tokenRequired": true,
                "id": id,
                "pollKey": poll_key,
                "code": code,
                "expiresIn": PENDING_TTL_MS / 1000,
                "autoApproved": auto_approved
            })))
        }
    }
}

async fn handle_pair_status(State(st): State<Arc<StreamDeckServerState>>, req: Request) -> Result<Json<Value>, ApiError> {
    let id = query_param(req.uri().query(), "id");
    let key = req.headers().get("x-pair-key").and_then(|v| v.to_str().ok()).unwrap_or_default().to_string();
    let result = st.pairing.lock().status(id.as_deref(), &key, now_ms());
    let body = match result {
        None => return Err(api_error(StatusCode::NOT_FOUND, "Unknown or expired pairing request")),
        Some(PairStatus::Pending) => return Ok(Json(json!({ "state": "pending" }))),
        Some(PairStatus::Approved(token)) => json!({ "state": "approved", "token": token }),
        Some(PairStatus::Denied) => json!({ "state": "denied" }),
        Some(PairStatus::Expired) => json!({ "state": "expired" }),
    };
    st.changed();
    Ok(Json(body))
}

async fn handle_ws(
    State((st, stop)): State<(Arc<StreamDeckServerState>, tokio::sync::watch::Receiver<bool>)>,
    ws: WebSocketUpgrade,
) -> impl IntoResponse {
    ws.max_message_size(MAX_BODY_BYTES).on_upgrade(move |socket| ws_loop(socket, st, stop))
}

fn frame(kind: &str, data: &impl serde::Serialize) -> Option<Message> {
    serde_json::to_string(&json!({ "type": kind, "data": data })).ok().map(|t| Message::Text(t.into()))
}

async fn ws_loop(mut socket: WebSocket, st: Arc<StreamDeckServerState>, mut stop: tokio::sync::watch::Receiver<bool>) {
    st.ws_clients.fetch_add(1, Ordering::Relaxed);
    st.changed();
    let mut rx = st.shared.player_tx.subscribe();
    let init = st.shared.player.read().clone();
    if let Some(m) = frame("state", &init) {
        let _ = socket.send(m).await;
    }
    loop {
        tokio::select! {
            _ = async { drop(stop.wait_for(|stop| *stop).await) } => {
                let _ = socket.send(Message::Close(None)).await;
                break;
            }
            next = st.shared.recv_player(&mut rx) => {
                let Some(state) = next else { break };
                let Some(m) = frame("state", &state) else { continue };
                if socket.send(m).await.is_err() {
                    break;
                }
            }
            msg = socket.recv() => {
                match msg {
                    Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                    Some(Ok(Message::Text(text))) => {
                        let reply = match serde_json::from_str::<Value>(&text).ok().as_ref().and_then(|v| v.get("type")).and_then(Value::as_str) {
                            Some("ping") => serde_json::to_string(&json!({ "type": "pong" })).ok().map(|t| Message::Text(t.into())),
                            Some("get-state") => frame("state", &st.shared.player.read().clone()),
                            _ => None,
                        };
                        if let Some(m) = reply {
                            if socket.send(m).await.is_err() {
                                break;
                            }
                        }
                    }
                    _ => {}
                }
            }
        }
    }
    st.ws_clients.fetch_sub(1, Ordering::Relaxed);
    st.changed();
}

fn router(state: Arc<StreamDeckServerState>, stop: tokio::sync::watch::Receiver<bool>) -> Router {
    let mut api = Router::new()
        .route("/", get(handle_root))
        .route("/health", get(handle_health))
        .route("/state", get(handle_state))
        .route("/volume", post(handle_volume))
        .route(
            "/volume/up",
            post(|State(st): State<Arc<StreamDeckServerState>>, body: axum::body::Bytes| handle_volume_step(st, body, true)),
        )
        .route(
            "/volume/down",
            post(|State(st): State<Arc<StreamDeckServerState>>, body: axum::body::Bytes| handle_volume_step(st, body, false)),
        )
        .route("/seek", post(handle_seek))
        .route("/lyrics/toggle", post(handle_lyrics_toggle))
        .route("/playlists", get(handle_playlists))
        .route("/playlists/play", post(handle_playlists))
        .route("/command", post(handle_command))
        .route("/extras", get(handle_extras))
        .route("/pair/ready", get(handle_pair_ready))
        .route("/pair/request", post(handle_pair_request))
        .route("/pair/status", get(handle_pair_status));
    // "/toggle" is the older name of "/toggle-play" in this build.
    for (path, cmd) in [
        ("/play", "play"),
        ("/pause", "pause"),
        ("/toggle-play", "toggle"),
        ("/toggle", "toggle"),
        ("/next", "next"),
        ("/previous", "previous"),
        ("/mute", "mute"),
        ("/unmute", "unmute"),
        ("/toggle-mute", "toggle-mute"),
        ("/like", "like"),
        ("/dislike", "dislike"),
        ("/shuffle", "shuffle"),
        ("/repeat", "repeat"),
    ] {
        api = api.route(path, post(move |State(st): State<Arc<StreamDeckServerState>>| simple(st, cmd)));
    }
    let ws = Router::new().route("/ws", get(handle_ws)).with_state((state.clone(), stop));
    Router::new()
        .nest(API_PREFIX, api.with_state(state.clone()))
        // The Stream Deck plugin connects to /ws; /api/v1/ws is kept for older scripts.
        .merge(ws.clone())
        .nest(API_PREFIX, ws)
        .layer(middleware::from_fn_with_state(state, guard))
        .layer(DefaultBodyLimit::max(MAX_BODY_BYTES))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn pairing_timeout_and_cancel_only_clear_matching_prompt() {
        let shared = AppSharedState::new();
        let prompt = |id: &str| PairPrompt { id: id.into(), client: String::new(), code: String::new() };
        let (old, _rx) = PendingPair::start(&shared, prompt("old"));
        let (current, rx) = PendingPair::start(&shared, prompt("current"));
        drop(old);
        assert_eq!(shared.pending_pair_prompt.read().as_ref().unwrap().id, "current");
        assert!(tokio::time::timeout(std::time::Duration::ZERO, rx).await.is_err());
        drop(current);
        assert!(shared.pending_pair_prompt.read().is_none());
        assert!(shared.current_popover.read().is_none());
        assert!(shared.pair_responders.lock().is_empty());
    }

    fn started(r: PairRequest) -> (String, String, String) {
        match r {
            PairRequest::Started { id, poll_key, code, .. } => (id, poll_key, code),
            other => panic!("expected a started request, got {other:?}"),
        }
    }

    #[test]
    fn token_is_handed_out_once_and_only_with_the_poll_key() {
        let mut p = Pairing::default();
        assert_eq!(p.request(Some("x"), None, 0), PairRequest::Open);
        let (id, key, code) = started(p.request(Some("Elgato <b>Stream Deck</b>"), Some("tok"), 1_000));
        assert_eq!(code.len(), 4);
        assert_eq!(key.len(), 48);
        assert!(matches!(p.request(None, Some("tok"), 1_001), PairRequest::Refused(StatusCode::CONFLICT, _)));
        assert_eq!(p.status(Some(&id), &key, 1_002), Some(PairStatus::Pending));
        p.settle(&id, true, Some("tok"), 2_000);
        assert_eq!(p.status(Some(&id), "wrong", 2_001), None);
        assert_eq!(p.status(Some(&id), &key, 2_002), Some(PairStatus::Approved("tok".into())));
        assert_eq!(p.status(Some(&id), &key, 2_003), None, "only once");
    }

    #[test]
    fn denials_cool_down_and_requests_are_rate_limited() {
        let mut p = Pairing::default();
        let (id, key, _) = started(p.request(None, Some("t"), 0));
        p.settle(&id, false, Some("t"), 10);
        assert_eq!(p.status(Some(&id), &key, 11), Some(PairStatus::Denied));
        assert!(matches!(p.request(None, Some("t"), 100), PairRequest::Refused(StatusCode::TOO_MANY_REQUESTS, _)));
        let mut q = Pairing::default();
        for i in 0..MAX_REQUESTS_PER_WINDOW as u64 {
            let (id, key, _) = started(q.request(None, Some("t"), i));
            q.settle(&id, true, Some("t"), i);
            assert!(q.status(Some(&id), &key, i).is_some());
        }
        assert!(matches!(q.request(None, Some("t"), 100), PairRequest::Refused(StatusCode::TOO_MANY_REQUESTS, _)));
        assert!(matches!(q.request(None, Some("t"), WINDOW_MS + 10), PairRequest::Started { .. }));
    }

    #[test]
    fn armed_request_is_auto_approved_and_late_answers_ignored() {
        let mut p = Pairing::default();
        p.arm(0);
        let (id, key, _) = match p.request(None, Some("t"), 5) {
            PairRequest::Started { id, poll_key, auto_approved: true, code, .. } => (id, poll_key, code),
            other => panic!("{other:?}"),
        };
        assert_eq!(p.status(Some(&id), &key, 6), Some(PairStatus::Approved("t".into())));
        assert_eq!(p.armed_until(7), 0, "arming is used up");
        let (id, key, _) = started(p.request(None, Some("t"), 10));
        p.settle(&id, true, Some("t"), 10 + PENDING_TTL_MS);
        assert_eq!(p.status(Some(&id), &key, 10 + PENDING_TTL_MS + 1), None);
    }

    #[test]
    fn access_rules() {
        let mut h = HeaderMap::new();
        h.insert("host", "127.0.0.1:26538".parse().unwrap());
        assert!(check_access(&h, None, Some("abc"), false).is_ok());
        assert_eq!(check_access(&h, None, Some("abc"), true).unwrap_err().0, StatusCode::UNAUTHORIZED);
        assert!(check_access(&h, Some("token=abc"), Some("abc"), true).is_ok());
        h.insert("authorization", "Bearer abc".parse().unwrap());
        assert!(check_access(&h, None, Some("abc"), true).is_ok());
        assert!(check_access(&h, None, Some("abd"), true).is_err());
        h.insert("host", "[::1]:80".parse().unwrap());
        assert!(check_access(&h, None, Some("abc"), true).is_ok());
        h.insert("host", "evil.example:26538".parse().unwrap());
        assert_eq!(check_access(&h, None, None, false).unwrap_err().0, StatusCode::FORBIDDEN);
        h.insert("host", "localhost".parse().unwrap());
        h.insert("origin", "https://evil.example".parse().unwrap());
        assert_eq!(check_access(&h, None, None, false).unwrap_err().0, StatusCode::FORBIDDEN);
        h.remove("host");
        h.remove("origin");
        assert!(check_access(&h, None, None, false).is_err(), "no Host header");
    }

    #[test]
    fn helpers() {
        assert!(ct_eq(b"abc", b"abc") && !ct_eq(b"abc", b"abd") && !ct_eq(b"abc", b"ab"));
        assert_eq!(clean_client_name(Some("Elgato <Stream>  Deck\n")), "Elgato Stream Deck");
        assert_eq!(clean_client_name(None), "A local app");
        assert!(is_allowed_command("eq:toggle:bass-boost") && is_allowed_command("sleep:toggle:track"));
        assert!(!is_allowed_command("sleep:start:7") && !is_allowed_command("eq:preset:Bad!") && !is_allowed_command("app:quit"));
        assert_eq!(valid_port(26538.0), Some(26538));
        assert_eq!(valid_port(80.0), None);
        assert_eq!(valid_port(70000.0), None);
        assert!(is_public_route("/api/v1/pair/status") && !is_public_route("/api/v1/state"));
        assert_eq!(query_param(Some("a=1&id=x%20y"), "id").as_deref(), Some("x y"));
    }
}
