use crate::settings::SettingsStore;
use crate::state::{AppSharedState, PlayerState, SettingValue};
use serde_json::json;
use std::sync::Arc;
use tokio::io::AsyncWriteExt;

#[cfg(windows)]
use tokio::net::windows::named_pipe::ClientOptions;

pub fn spawn_discord_worker(shared: Arc<AppSharedState>, settings: Arc<SettingsStore>) {
    tauri::async_runtime::spawn(async move {
        let mut rx = shared.player_tx.subscribe();
        let mut last_key = String::new();
        while let Some(state) = shared.recv_player(&mut rx).await {
            let rec = settings.get_plugin("discord");
            if rec.enabled == Some(false) {
                continue;
            }
            let key = format!("{}|{}|{}", state.video_id, state.is_playing, state.title);
            if key == last_key {
                continue;
            }
            last_key = key;
            let app_id = rec
                .settings
                .as_ref()
                .and_then(|m| match m.get("appId") {
                    Some(SettingValue::String(s)) if !s.is_empty() => Some(s.clone()),
                    _ => None,
                })
                .unwrap_or_else(|| "1299449437820223548".to_string());
            let show_button = rec
                .settings
                .as_ref()
                .and_then(|m| match m.get("showButton") {
                    Some(SettingValue::Bool(b)) => Some(*b),
                    _ => None,
                })
                .unwrap_or(true);
            let _ = update_presence(&app_id, show_button, &state).await;
        }
    });
}

#[cfg(windows)]
async fn update_presence(app_id: &str, show_button: bool, state: &PlayerState) -> Result<(), ()> {
    for i in 0..10 {
        let pipe_name = format!(r"\\.\pipe\discord-ipc-{i}");
        if let Ok(mut client) = ClientOptions::new().open(&pipe_name) {
            let handshake = json!({ "v": 1, "client_id": app_id });
            write_frame(&mut client, 0, &handshake.to_string()).await?;
            let activity = if state.has_track && state.is_playing && !state.is_ad {
                let mut act = json!({
                    "type": 2,
                    "details": if state.title.is_empty() { "YouTube Music" } else { &state.title },
                    "state": if state.artist.is_empty() { "Listening" } else { &state.artist },
                    "assets": {
                        "large_image": if state.artwork_url.is_empty() { "ytm" } else { &state.artwork_url },
                        "large_text": if state.album.is_empty() { "YouTube Music" } else { &state.album },
                    }
                });
                if show_button && !state.video_id.is_empty() {
                    act["buttons"] = json!([{
                        "label": "Listen on YouTube Music",
                        "url": format!("https://music.youtube.com/watch?v={}", state.video_id)
                    }]);
                }
                json!({
                    "cmd": "SET_ACTIVITY",
                    "args": { "pid": std::process::id(), "activity": act },
                    "nonce": uuid::Uuid::new_v4().to_string()
                })
            } else {
                json!({
                    "cmd": "SET_ACTIVITY",
                    "args": { "pid": std::process::id() },
                    "nonce": uuid::Uuid::new_v4().to_string()
                })
            };
            write_frame(&mut client, 1, &activity.to_string()).await?;
            return Ok(());
        }
    }
    Err(())
}

#[cfg(windows)]
async fn write_frame(
    pipe: &mut tokio::net::windows::named_pipe::NamedPipeClient,
    op: u32,
    payload: &str,
) -> Result<(), ()> {
    let bytes = payload.as_bytes();
    let mut buf = Vec::with_capacity(8 + bytes.len());
    buf.extend_from_slice(&op.to_le_bytes());
    buf.extend_from_slice(&(bytes.len() as u32).to_le_bytes());
    buf.extend_from_slice(bytes);
    pipe.write_all(&buf).await.map_err(|_| ())
}

#[cfg(not(windows))]
async fn update_presence(_app_id: &str, _show_button: bool, _state: &PlayerState) -> Result<(), ()> {
    Ok(())
}
