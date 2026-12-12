use crate::settings::SettingsStore;
use crate::state::{AppSharedState, PairPrompt, PlayerState, SettingValue};
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Json};
use axum::routing::{get, post};
use axum::Router;
use rand::Rng;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use tauri::{AppHandle, Emitter, Manager};

pub struct StreamDeckServerState {
    pub shared: Arc<AppSharedState>,
    pub settings: Arc<SettingsStore>,
    pub app: AppHandle,
    pub ws_clients: AtomicUsize,
}

#[derive(Deserialize)]
struct TokenQuery {
    token: Option<String>,
}

#[derive(Deserialize)]
struct PairRequestBody {
    client: Option<String>,
}

#[derive(Deserialize)]
struct PairStatusQuery {
    id: Option<String>,
}

fn check_access(headers: &HeaderMap, query_token: Option<&str>, configured_token: Option<&str>, needs_token: bool) -> Result<(), (StatusCode, Json<Value>)> {
    if let Some(host) = headers.get("host").and_then(|v| v.to_str().ok()) {
        let h = host.split(':').next().unwrap_or("").to_lowercase();
        if h != "127.0.0.1" && h != "localhost" && h != "[::1]" {
            return Err((StatusCode::FORBIDDEN, Json(json!({ "error": "Forbidden host" }))));
        }
    }
    if headers.contains_key("origin") {
        return Err((StatusCode::FORBIDDEN, Json(json!({ "error": "Browser origins are not allowed" }))));
    }
    if needs_token {
        if let Some(expected) = configured_token.filter(|t| !t.is_empty()) {
            let bearer = headers
                .get("authorization")
                .and_then(|v| v.to_str().ok())
                .and_then(|s| s.strip_prefix("Bearer ").or_else(|| s.strip_prefix("bearer ")))
                .map(str::trim);
            let given = bearer.or(query_token);
            if given != Some(expected) {
                return Err((StatusCode::UNAUTHORIZED, Json(json!({ "error": "Missing or invalid bearer token" }))));
            }
        }
    }
    Ok(())
}

fn get_configured_token(settings: &SettingsStore) -> Option<String> {
    let rec = settings.get_plugin("stream-deck-api");
    rec.settings.and_then(|m| match m.get("token") {
        Some(SettingValue::String(s)) if !s.is_empty() => Some(s.clone()),
        _ => None,
    })
}

pub fn exec_ytm_command(app: &AppHandle, cmd_json: Value) {
    if let Some(wv) = app.get_webview("ytm") {
        let js = format!("window.__ytmdExec && window.__ytmdExec({});", cmd_json);
        let _ = wv.eval(&js);
    }
}

async fn handle_health(State(st): State<Arc<StreamDeckServerState>>) -> Json<Value> {
    Json(json!({
        "ok": true,
        "version": env!("CARGO_PKG_VERSION"),
        "clients": st.ws_clients.load(Ordering::Relaxed)
    }))
}

async fn handle_state(
    State(st): State<Arc<StreamDeckServerState>>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
) -> Result<Json<PlayerState>, (StatusCode, Json<Value>)> {
    let tok = get_configured_token(&st.settings);
    check_access(&headers, q.token.as_deref(), tok.as_deref(), true)?;
    Ok(Json(st.shared.player.read().clone()))
}

async fn handle_simple_cmd(
    State(st): State<Arc<StreamDeckServerState>>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
    cmd_type: &'static str,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let tok = get_configured_token(&st.settings);
    check_access(&headers, q.token.as_deref(), tok.as_deref(), true)?;
    exec_ytm_command(&st.app, json!({ "type": cmd_type }));
    Ok(Json(json!({ "ok": true })))
}

async fn handle_volume(
    State(st): State<Arc<StreamDeckServerState>>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let tok = get_configured_token(&st.settings);
    check_access(&headers, q.token.as_deref(), tok.as_deref(), true)?;
    let vol = body.get("volume").and_then(|v| v.as_f64()).unwrap_or(50.0).clamp(0.0, 100.0).round() as u32;
    exec_ytm_command(&st.app, json!({ "type": "setVolume", "volume": vol }));
    Ok(Json(json!({ "ok": true, "volume": vol })))
}

async fn handle_seek(
    State(st): State<Arc<StreamDeckServerState>>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let tok = get_configured_token(&st.settings);
    check_access(&headers, q.token.as_deref(), tok.as_deref(), true)?;
    let time = body.get("time").and_then(|v| v.as_f64()).unwrap_or(0.0).max(0.0);
    exec_ytm_command(&st.app, json!({ "type": "seek", "time": time }));
    Ok(Json(json!({ "ok": true })))
}

async fn handle_pair_ready(headers: HeaderMap) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_access(&headers, None, None, false)?;
    Ok(Json(json!({ "ready": true })))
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

async fn handle_pair_request(
    State(st): State<Arc<StreamDeckServerState>>,
    headers: HeaderMap,
    Json(body): Json<PairRequestBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_access(&headers, None, None, false)?;
    let id = uuid::Uuid::new_v4().to_string();
    let code = format!("{:06}", rand::thread_rng().gen_range(0..1_000_000));
    let client = body.client.unwrap_or_else(|| "Stream Deck".to_string());

    let (mut guard, rx) = PendingPair::start(&st.shared, PairPrompt { id, client, code });
    guard.app = Some(&st.app);
    if let Some(w) = st.app.get_window("main") {
        crate::windows::layout_children(&w, &st.shared);
    }
    let _ = st.app.emit("popover:show", "pair");

    let allowed = tokio::time::timeout(std::time::Duration::from_secs(60), rx)
        .await
        .ok()
        .and_then(|r| r.ok())
        .unwrap_or(false);

    drop(guard);
    if allowed {
        let token = get_configured_token(&st.settings).unwrap_or_else(|| {
            let t = uuid::Uuid::new_v4().to_string().replace('-', "");
            let mut map = HashMap::new();
            map.insert("token".to_string(), SettingValue::String(t.clone()));
            st.settings.set_plugin("stream-deck-api", None, Some(map));
            t
        });
        Ok(Json(json!({ "ok": true, "approved": true, "token": token })))
    } else {
        Ok(Json(json!({ "ok": false, "approved": false })))
    }
}

async fn handle_pair_status(
    State(st): State<Arc<StreamDeckServerState>>,
    headers: HeaderMap,
    Query(_q): Query<PairStatusQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_access(&headers, None, None, false)?;
    let paired = get_configured_token(&st.settings).is_some();
    Ok(Json(json!({ "paired": paired })))
}

async fn handle_ws(
    State(st): State<Arc<StreamDeckServerState>>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
    ws: WebSocketUpgrade,
) -> Result<impl IntoResponse, (StatusCode, Json<Value>)> {
    let tok = get_configured_token(&st.settings);
    check_access(&headers, q.token.as_deref(), tok.as_deref(), true)?;
    Ok(ws.on_upgrade(move |socket| ws_loop(socket, st)))
}

async fn ws_loop(mut socket: WebSocket, st: Arc<StreamDeckServerState>) {
    st.ws_clients.fetch_add(1, Ordering::Relaxed);
    let mut rx = st.shared.player_tx.subscribe();

    // Send initial state
    let init = st.shared.player.read().clone();
    if let Ok(txt) = serde_json::to_string(&json!({ "type": "state", "data": init })) {
        let _ = socket.send(Message::Text(txt.into())).await;
    }

    loop {
        tokio::select! {
            next = st.shared.recv_player(&mut rx) => {
                    let Some(state) = next else { break };
                if let Ok(txt) = serde_json::to_string(&json!({ "type": "state", "data": state })) {
                    if socket.send(Message::Text(txt.into())).await.is_err() {
                        break;
                    }
                }
            }
            msg = socket.recv() => {
                match msg {
                    Some(Ok(Message::Close(_))) | None => break,
                    Some(Ok(Message::Ping(p))) => {
                        let _ = socket.send(Message::Pong(p)).await;
                    }
                    _ => {}
                }
            }
        }
    }
    st.ws_clients.fetch_sub(1, Ordering::Relaxed);
}

pub fn spawn_server(state: Arc<StreamDeckServerState>, port: u16) {
    tauri::async_runtime::spawn(async move {
        let router = Router::new()
            .route("/api/v1/health", get(handle_health))
            .route("/api/v1/state", get(handle_state))
            .route("/api/v1/play", post(|st, h, q| handle_simple_cmd(st, h, q, "play")))
            .route("/api/v1/pause", post(|st, h, q| handle_simple_cmd(st, h, q, "pause")))
            .route("/api/v1/toggle", post(|st, h, q| handle_simple_cmd(st, h, q, "toggle")))
            .route("/api/v1/next", post(|st, h, q| handle_simple_cmd(st, h, q, "next")))
            .route("/api/v1/previous", post(|st, h, q| handle_simple_cmd(st, h, q, "previous")))
            .route("/api/v1/mute", post(|st, h, q| handle_simple_cmd(st, h, q, "mute")))
            .route("/api/v1/unmute", post(|st, h, q| handle_simple_cmd(st, h, q, "unmute")))
            .route("/api/v1/like", post(|st, h, q| handle_simple_cmd(st, h, q, "like")))
            .route("/api/v1/dislike", post(|st, h, q| handle_simple_cmd(st, h, q, "dislike")))
            .route("/api/v1/shuffle", post(|st, h, q| handle_simple_cmd(st, h, q, "shuffle")))
            .route("/api/v1/repeat", post(|st, h, q| handle_simple_cmd(st, h, q, "repeat")))
            .route("/api/v1/volume", post(handle_volume))
            .route("/api/v1/seek", post(handle_seek))
            .route("/api/v1/pair/ready", get(handle_pair_ready))
            .route("/api/v1/pair/request", post(handle_pair_request))
            .route("/api/v1/pair/status", get(handle_pair_status))
            .route("/api/v1/ws", get(handle_ws))
            .with_state(state);

        let addr = SocketAddr::from(([127, 0, 0, 1], port));
        if let Ok(listener) = tokio::net::TcpListener::bind(addr).await {
            let _ = axum::serve(listener, router).await;
        }
    });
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
}
