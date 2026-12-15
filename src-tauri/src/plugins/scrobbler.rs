use crate::settings::SettingsStore;
use crate::state::{AppSharedState, SettingValue};
use serde_json::json;
use std::sync::Arc;

pub fn spawn_scrobbler_worker(shared: Arc<AppSharedState>, settings: Arc<SettingsStore>) {
    tauri::async_runtime::spawn(async move {
        let client = crate::plugins::http::client();
        let mut rx = shared.player_tx.subscribe();
        let mut scrobbled_key = String::new();

        while let Some(state) = shared.recv_player(&mut rx).await {
            let rec = settings.get_plugin("scrobbler");
            if rec.enabled != Some(true) || !state.has_track || state.is_ad || !state.is_playing {
                continue;
            }
            let threshold = (state.duration * 0.5).clamp(15.0, 240.0);
            if state.current_time < threshold {
                continue;
            }
            let key = format!("{}::{}", state.artist, state.title);
            if key == scrobbled_key {
                continue;
            }
            scrobbled_key = key;

            let map = rec.settings.unwrap_or_default();
            let service = match map.get("service") {
                Some(SettingValue::String(s)) => s.as_str(),
                _ => "lastfm",
            };

            if service == "listenbrainz" {
                if let Some(SettingValue::String(tok)) = map.get("listenbrainzToken") {
                    if !tok.is_empty() {
                        let ts = std::time::SystemTime::now()
                            .duration_since(std::time::UNIX_EPOCH)
                            .map(|d| d.as_secs())
                            .unwrap_or(0);
                        let body = json!({
                            "listen_type": "single",
                            "payload": [{
                                "listened_at": ts,
                                "track_metadata": {
                                    "artist_name": state.artist,
                                    "track_name": state.title,
                                    "release_name": state.album
                                }
                            }]
                        });
                        let _ = client
                            .post("https://api.listenbrainz.org/1/submit-listens")
                            .header("Authorization", format!("Token {tok}"))
                            .json(&body)
                            .send()
                            .await;
                    }
                }
            } else if service == "lastfm" {
                let api_key = match map.get("apiKey") {
                    Some(SettingValue::String(s)) if !s.is_empty() => s.clone(),
                    _ => continue,
                };
                let api_secret = match map.get("apiSecret") {
                    Some(SettingValue::String(s)) if !s.is_empty() => s.clone(),
                    _ => continue,
                };
                let sk = match map.get("sessionKey") {
                    Some(SettingValue::String(s)) if !s.is_empty() => s.clone(),
                    _ => continue,
                };
                let ts = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_secs())
                    .unwrap_or(0)
                    .to_string();
                let sig_raw = format!(
                    "api_key{}artist{}methodtrack.scrobblesk{}timestamp{}track{}{}",
                    api_key, state.artist, sk, ts, state.title, api_secret
                );
                let sig = format!("{:x}", md5_digest(&sig_raw));
                let _ = client
                    .post("https://ws.audioscrobbler.com/2.0/")
                    .form(&[
                        ("method", "track.scrobble"),
                        ("api_key", &api_key),
                        ("sk", &sk),
                        ("artist", &state.artist),
                        ("track", &state.title),
                        ("timestamp", &ts),
                        ("api_sig", &sig),
                        ("format", "json"),
                    ])
                    .send()
                    .await;
            }
        }
    });
}

fn md5_digest(input: &str) -> u128 {
    use md5::{Digest, Md5};
    let mut h = Md5::new();
    h.update(input.as_bytes());
    u128::from_be_bytes(h.finalize().into())
}
