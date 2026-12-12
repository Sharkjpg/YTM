use crate::state::{now_ms, AppSharedState, UpdateStatus};
use serde::Deserialize;
use std::sync::Arc;
use tauri::{AppHandle, Emitter};

#[derive(Deserialize)]
struct GhRelease {
    tag_name: String,
    body: Option<String>,
}

pub async fn check_for_updates(app: &AppHandle, shared: &Arc<AppSharedState>) -> UpdateStatus {
    {
        let mut u = shared.updates.write();
        u.state = "checking".to_string();
        let _ = app.emit("updates:status", &*u);
    }

    let client = reqwest::Client::builder()
        .user_agent("YTMDesktop-Tauri/1.0")
        .build()
        .unwrap_or_default();

    let status = match client
        .get("https://api.github.com/repos/Sharkjpg/YTM/releases/latest")
        .send()
        .await
    {
        Ok(resp) if resp.status().is_success() => {
            if let Ok(rel) = resp.json::<GhRelease>().await {
                let latest = rel.tag_name.trim_start_matches('v').to_string();
                let current = env!("CARGO_PKG_VERSION").to_string();
                let state = if latest != current {
                    "available"
                } else {
                    "none"
                };
                UpdateStatus {
                    state: state.to_string(),
                    message: None,
                    version: Some(latest),
                    percent: None,
                    current_version: Some(current),
                    notes: rel.body,
                    portable: Some(false),
                    can_install: Some(false),
                    fallback: Some(true),
                    checked_at: Some(now_ms()),
                }
            } else {
                UpdateStatus {
                    state: "error".to_string(),
                    message: Some("Invalid release response".to_string()),
                    ..UpdateStatus::default()
                }
            }
        }
        Ok(resp) => UpdateStatus {
            state: "error".to_string(),
            message: Some(format!("HTTP {}", resp.status())),
            ..UpdateStatus::default()
        },
        Err(e) => UpdateStatus {
            state: "error".to_string(),
            message: Some(e.to_string()),
            ..UpdateStatus::default()
        },
    };

    *shared.updates.write() = status.clone();
    let _ = app.emit("updates:status", &status);
    status
}
