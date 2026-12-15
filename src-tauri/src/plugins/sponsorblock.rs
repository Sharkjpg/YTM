use crate::plugins::stream_deck_api::exec_ytm_command;
use crate::settings::SettingsStore;
use crate::state::AppSharedState;
use serde::Deserialize;
use serde_json::json;
use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::AppHandle;

const RETRY_AFTER: Duration = Duration::from_secs(30);

/// Segments to skip; `Some(vec![])` when SponsorBlock has none (HTTP 404), `None` when the lookup failed
/// (network error, timeout, server error, bad body), which must not be cached as "no segments".
async fn fetch_segments(client: &reqwest::Client, url: &str) -> Option<Vec<[f64; 2]>> {
    let resp = client.get(url).send().await.ok()?;
    if resp.status() == reqwest::StatusCode::NOT_FOUND {
        return Some(Vec::new());
    }
    if !resp.status().is_success() {
        return None;
    }
    let segs = resp.json::<Vec<SbSegment>>().await.ok()?;
    Some(
        segs.into_iter()
            .filter(|s| s.category == "music_offtopic" || s.category == "sponsor")
            .map(|s| s.segment)
            .collect(),
    )
}

#[derive(Deserialize)]
struct SbSegment {
    segment: [f64; 2],
    category: String,
}

pub fn spawn_sponsorblock_worker(
    app: AppHandle,
    shared: Arc<AppSharedState>,
    settings: Arc<SettingsStore>,
) {
    tauri::async_runtime::spawn(async move {
        let client = crate::plugins::http::client();
        let mut rx = shared.player_tx.subscribe();
        let mut cache: HashMap<String, Vec<[f64; 2]>> = HashMap::new();
        // A failed lookup is retried after a pause instead of being cached as "no segments".
        let mut failed: HashMap<String, Instant> = HashMap::new();
        let mut last_skip_to: f64 = -1.0;

        let mut pending = None;
        loop {
            let state = match pending.take() {
                Some(state) => state,
                None => match shared.recv_player(&mut rx).await {
                    Some(state) => state,
                    None => break,
                },
            };
            if !shared.player.read().same_track(&state) {
                continue;
            }
            let rec = settings.get_plugin("sponsorblock");
            if rec.enabled == Some(false)
                || state.video_id.is_empty()
                || !state.is_playing
                || state.is_ad
            {
                continue;
            }
            if !cache.contains_key(&state.video_id) {
                if failed.get(&state.video_id).is_some_and(|at| at.elapsed() < RETRY_AFTER) {
                    continue;
                }
                let url = format!(
                    "https://sponsor.ajay.app/api/skipSegments?videoID={}&categories=[\"music_offtopic\",\"sponsor\",\"intro\",\"outro\"]",
                    urlencoding::encode(&state.video_id)
                );
                let fetch = fetch_segments(client, &url);
                let Some(result) = shared.while_current(&mut rx, &state, fetch).await else {
                    rx = rx.resubscribe();
                    let latest = shared.player.read().clone();
                    pending = Some(latest);
                    continue;
                };
                let Some(segs) = result else {
                    if failed.len() > 64 {
                        failed.clear();
                    }
                    failed.insert(state.video_id.clone(), Instant::now());
                    continue;
                };
                failed.remove(&state.video_id);
                if cache.len() > 64 {
                    cache.clear();
                }
                cache.insert(state.video_id.clone(), segs);
                last_skip_to = -1.0;
            }
            let latest = shared.player.read().clone();
            if !latest.same_track(&state) || !latest.is_playing {
                continue;
            }
            let state = latest;
            if let Some(segs) = cache.get(&state.video_id) {
                for [start, end] in segs {
                    if state.current_time >= *start
                        && state.current_time < *end - 0.5
                        && (end - last_skip_to).abs() > 1.0
                    {
                        last_skip_to = *end;
                        exec_ytm_command(
                            &app,
                            json!({ "type": "seek", "time": *end, "videoId": state.video_id }),
                        );
                        break;
                    }
                }
            }
        }
    });
}
