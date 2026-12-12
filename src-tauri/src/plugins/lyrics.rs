use crate::settings::SettingsStore;
use crate::state::{AppSharedState, LyricLine, LyricsPayload, PlayerState};
use crate::windows::WindowMode;
use serde::Deserialize;
use std::path::PathBuf;
use std::sync::Arc;
use tauri::{AppHandle, Emitter};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LrcLibResp {
    synced_lyrics: Option<String>,
    plain_lyrics: Option<String>,
}

pub fn parse_lrc(raw: &str) -> Vec<LyricLine> {
    let mut lines = Vec::new();
    for line in raw.lines() {
        let trimmed = line.trim();
        if !trimmed.starts_with('[') {
            continue;
        }
        if let Some(close) = trimmed.find(']') {
            let tag = &trimmed[1..close];
            let text = trimmed[close + 1..].trim().to_string();
            if let Some((m, s)) = tag.split_once(':') {
                if let (Ok(min), Ok(sec)) = (m.parse::<f64>(), s.parse::<f64>()) {
                    lines.push(LyricLine {
                        time: min * 60.0 + sec,
                        text,
                        end: None,
                        words: None,
                        synthetic: None,
                    });
                }
            }
        }
    }
    lines.sort_by(|a, b| {
        a.time
            .partial_cmp(&b.time)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    lines
}

fn wanted(shared: &AppSharedState, track: &PlayerState, enabled: bool) -> bool {
    enabled
        && track.has_track
        && !track.is_ad
        && !track.title.is_empty()
        && !track.video_id.is_empty()
        && (*shared.mini_visible.read()
            || (*shared.lyrics_visible.read()
                && *shared.window_mode.read() == WindowMode::Foreground))
}

fn publish(app: &AppHandle, shared: &AppSharedState, payload: LyricsPayload) {
    *shared.lyrics.write() = payload;
    let _ = app.emit("lyrics:update", &*shared.lyrics.read());
}

pub fn spawn_lyrics_worker(
    app: AppHandle,
    shared: Arc<AppSharedState>,
    settings: Arc<SettingsStore>,
    cache_dir: PathBuf,
) {
    tauri::async_runtime::spawn(async move {
        let client = reqwest::Client::builder()
            .user_agent("YTMDesktop-Tauri/1.0")
            .build()
            .unwrap_or_default();
        let mut rx = shared.player_tx.subscribe();
        let enabled = || settings.get_plugin("lyrics").enabled.unwrap_or(true);
        loop {
            rx = rx.resubscribe();
            let state = shared.player.read().clone();
            let active = wanted(&shared, &state, enabled());
            if active {
                let key = format!("{}::{}", state.artist, state.title);
                let loading = LyricsPayload {
                    status: "loading".to_string(),
                    source: String::new(),
                    key: key.clone(),
                    title: state.title.clone(),
                    artist: state.artist.clone(),
                    lines: Vec::new(),
                };
                {
                    let current = shared.player.read();
                    if !current.same_track(&state) {
                        continue;
                    }
                    publish(&app, &shared, loading);
                }
                let fetch = load_lyrics(&client, &cache_dir, &state, key);
                let request = shared.while_current(&mut rx, &state, fetch);
                tokio::pin!(request);
                let payload = loop {
                    tokio::select! {
                        biased;
                        _ = shared.lyrics_changed.notified() => {
                            if !wanted(&shared, &state, enabled()) { break None; }
                        }
                        result = &mut request => break result,
                    }
                };
                let Some(payload) = payload else { continue };
                let current = shared.player.read();
                if !current.same_track(&state) || !wanted(&shared, &current, enabled()) {
                    continue;
                }
                publish(&app, &shared, payload);
            } else if shared.lyrics.read().status != "idle" {
                publish(&app, &shared, LyricsPayload::default());
            }
            loop {
                tokio::select! {
                    _ = shared.lyrics_changed.notified() => {
                        if active != wanted(&shared, &state, enabled()) { break; }
                    }
                    next = shared.recv_player(&mut rx) => {
                        let Some(next) = next else { return };
                        if !state.same_track(&next) { break; }
                    }
                }
            }
        }
    });
}

async fn load_lyrics(
    client: &reqwest::Client,
    cache_dir: &std::path::Path,
    state: &PlayerState,
    key: String,
) -> LyricsPayload {
    let safe_name = format!("{:x}.json", md5_hash(&format!("{}::{key}", state.video_id)));
    let cache_path = cache_dir.join("lyrics-cache").join(safe_name);
    if let Ok(cached_str) = tokio::fs::read_to_string(&cache_path).await {
        if let Ok(mut cached) = serde_json::from_str::<LyricsPayload>(&cached_str) {
            cached.source = "cache".to_string();
            return cached;
        }
    }

    let url = format!(
        "https://lrclib.net/api/get?artist_name={}&track_name={}&duration={}",
        urlencoding::encode(&state.artist),
        urlencoding::encode(&state.title),
        state.duration.round() as u64
    );

    let payload = match client.get(&url).send().await {
        Ok(resp) if resp.status().is_success() => {
            if let Ok(body) = resp.json::<LrcLibResp>().await {
                if let Some(synced) = body.synced_lyrics.filter(|s| !s.trim().is_empty()) {
                    LyricsPayload {
                        status: "synced".to_string(),
                        source: "lrclib".to_string(),
                        key: key.clone(),
                        title: state.title.clone(),
                        artist: state.artist.clone(),
                        lines: parse_lrc(&synced),
                    }
                } else if let Some(plain) = body.plain_lyrics.filter(|s| !s.trim().is_empty()) {
                    LyricsPayload {
                        status: "plain".to_string(),
                        source: "lrclib".to_string(),
                        key: key.clone(),
                        title: state.title.clone(),
                        artist: state.artist.clone(),
                        lines: plain
                            .lines()
                            .map(|l| LyricLine {
                                time: -1.0,
                                text: l.to_string(),
                                end: None,
                                words: None,
                                synthetic: None,
                            })
                            .collect(),
                    }
                } else {
                    LyricsPayload {
                        status: "none".to_string(),
                        source: String::new(),
                        key: key.clone(),
                        title: state.title.clone(),
                        artist: state.artist.clone(),
                        lines: Vec::new(),
                    }
                }
            } else {
                LyricsPayload {
                    status: "none".to_string(),
                    source: String::new(),
                    key: key.clone(),
                    title: state.title.clone(),
                    artist: state.artist.clone(),
                    lines: Vec::new(),
                }
            }
        }
        Ok(_) => LyricsPayload {
            status: "none".to_string(),
            source: String::new(),
            key: key.clone(),
            title: state.title.clone(),
            artist: state.artist.clone(),
            lines: Vec::new(),
        },
        Err(_) => LyricsPayload {
            status: "offline".to_string(),
            source: String::new(),
            key: key.clone(),
            title: state.title.clone(),
            artist: state.artist.clone(),
            lines: Vec::new(),
        },
    };

    if payload.status == "synced" || payload.status == "plain" {
        if let Some(parent) = cache_path.parent() {
            let _ = tokio::fs::create_dir_all(parent).await;
        }
        if let Ok(json) = serde_json::to_string(&payload) {
            let _ = tokio::fs::write(&cache_path, json).await;
        }
    }

    payload
}

fn md5_hash(input: &str) -> u128 {
    use md5::{Digest, Md5};
    let mut h = Md5::new();
    h.update(input.as_bytes());
    let res = h.finalize();
    u128::from_be_bytes(res.into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lyrics_gate_requires_an_enabled_visible_consumer_and_track() {
        let shared = AppSharedState::new();
        let mut track = PlayerState {
            has_track: true,
            video_id: "a".into(),
            title: "song".into(),
            ..Default::default()
        };
        assert!(!wanted(&shared, &track, true));
        *shared.lyrics_visible.write() = true;
        assert!(!wanted(&shared, &track, false));
        assert!(wanted(&shared, &track, true));
        *shared.window_mode.write() = crate::windows::WindowMode::Tray;
        assert!(!wanted(&shared, &track, true));
        *shared.mini_visible.write() = true;
        assert!(wanted(&shared, &track, true));
        track.has_track = false;
        assert!(!wanted(&shared, &track, true));
    }

    #[tokio::test]
    async fn stale_lyrics_are_cancelled_even_with_identical_metadata() {
        let shared = AppSharedState::new();
        let mut rx = shared.player_tx.subscribe();
        let track = PlayerState {
            has_track: true,
            video_id: "a".into(),
            title: "song".into(),
            ..Default::default()
        };
        *shared.player.write() = track.clone();
        let changed = PlayerState {
            video_id: "b".into(),
            ..track.clone()
        };
        let fetch = async {
            *shared.player.write() = changed.clone();
            shared.player_tx.send(changed).unwrap();
            tokio::task::yield_now().await;
            "stale"
        };
        assert!(shared.while_current(&mut rx, &track, fetch).await.is_none());
    }
}
