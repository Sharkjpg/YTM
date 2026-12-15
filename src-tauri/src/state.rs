use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use tokio::sync::broadcast;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum ProviderId {
    YoutubeMusic,
    Soundcloud,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum LikeState {
    Like,
    Dislike,
    Indifferent,
    Unknown,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum RepeatMode {
    None,
    All,
    One,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlayerState {
    pub active_provider: ProviderId,
    pub has_track: bool,
    pub is_ad: bool,
    pub video_id: String,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub artwork_url: String,
    pub duration: f64,
    pub current_time: f64,
    pub is_playing: bool,
    pub volume: u32,
    pub is_muted: bool,
    pub like_state: LikeState,
    pub shuffle: bool,
    pub repeat: RepeatMode,
    pub updated_at: u64,
}

impl Default for PlayerState {
    fn default() -> Self {
        Self {
            active_provider: ProviderId::YoutubeMusic,
            has_track: false,
            is_ad: false,
            video_id: String::new(),
            title: String::new(),
            artist: String::new(),
            album: String::new(),
            artwork_url: String::new(),
            duration: 0.0,
            current_time: 0.0,
            is_playing: false,
            volume: 100,
            is_muted: false,
            like_state: LikeState::Unknown,
            shuffle: false,
            repeat: RepeatMode::None,
            updated_at: 0,
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PageSnapshot {
    pub has_track: bool,
    pub is_ad: bool,
    pub video_id: String,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub artwork_url: String,
    pub duration: f64,
    pub current_time: f64,
    pub is_playing: bool,
    pub volume: u32,
    pub is_muted: bool,
    pub like_state: LikeState,
    pub shuffle: bool,
    pub repeat: RepeatMode,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum SettingValue {
    Bool(bool),
    Number(f64),
    String(String),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SelectOption {
    pub value: String,
    pub label: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum SettingField {
    Boolean {
        key: String,
        label: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        description: Option<String>,
    },
    Number {
        key: String,
        label: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        description: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        min: Option<f64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        max: Option<f64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        step: Option<f64>,
    },
    Range {
        key: String,
        label: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        description: Option<String>,
        min: f64,
        max: f64,
        #[serde(skip_serializing_if = "Option::is_none")]
        step: Option<f64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        unit: Option<String>,
    },
    Text {
        key: String,
        label: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        description: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        placeholder: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        secret: Option<bool>,
    },
    Select {
        key: String,
        label: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        description: Option<String>,
        options: Vec<SelectOption>,
    },
    Action {
        key: String,
        label: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        description: Option<String>,
        #[serde(rename = "actionId")]
        action_id: String,
    },
    Section {
        key: String,
        label: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginInfo {
    pub id: String,
    pub name: String,
    pub description: String,
    pub enabled: bool,
    pub settings: HashMap<String, SettingValue>,
    pub fields: Vec<SettingField>,
    pub status: HashMap<String, SettingValue>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GeneralSettings {
    pub media_keys: String,
    pub launch_at_login: bool,
    pub check_for_updates: bool,
}

impl Default for GeneralSettings {
    fn default() -> Self {
        Self {
            media_keys: "native".to_string(),
            launch_at_login: false,
            check_for_updates: true,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LyricWord {
    pub time: f64,
    pub text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LyricLine {
    pub time: f64,
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub end: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub words: Option<Vec<LyricWord>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub synthetic: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LyricsPayload {
    pub status: String,
    pub source: String,
    pub key: String,
    pub title: String,
    pub artist: String,
    pub lines: Vec<LyricLine>,
}

impl Default for LyricsPayload {
    fn default() -> Self {
        Self {
            status: "idle".to_string(),
            source: String::new(),
            key: String::new(),
            title: String::new(),
            artist: String::new(),
            lines: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandInfo {
    pub id: String,
    pub title: String,
    pub group: String,
    pub keywords: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct NavState {
    pub can_go_back: bool,
    pub can_go_forward: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairPrompt {
    pub id: String,
    pub client: String,
    pub code: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateStatus {
    pub state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub percent: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub current_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub notes: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub portable: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub can_install: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fallback: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub checked_at: Option<u64>,
}

impl Default for UpdateStatus {
    fn default() -> Self {
        Self {
            state: "idle".to_string(),
            message: None,
            version: None,
            percent: None,
            current_version: Some(env!("CARGO_PKG_VERSION").to_string()),
            notes: None,
            portable: Some(false),
            can_install: Some(false),
            fallback: Some(true),
            checked_at: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CookieImportResult {
    pub ok: bool,
    pub imported: usize,
    pub skipped: usize,
    pub message: String,
}

pub struct AppSharedState {
    pub player: parking_lot::RwLock<PlayerState>,
    pub player_tx: broadcast::Sender<PlayerState>,
    pub nav: parking_lot::RwLock<NavState>,
    pub lyrics: parking_lot::RwLock<LyricsPayload>,
    pub updates: parking_lot::RwLock<UpdateStatus>,
    pub pending_settings_tab: parking_lot::RwLock<Option<String>>,
    pub current_popover: parking_lot::RwLock<Option<String>>,
    pub pending_pair_prompt: parking_lot::RwLock<Option<PairPrompt>>,
    pub pair_responders: parking_lot::Mutex<HashMap<String, tokio::sync::oneshot::Sender<bool>>>,
    pub window_mode: parking_lot::RwLock<crate::windows::WindowMode>,
    pub lyrics_visible: parking_lot::RwLock<bool>,
    pub settings_visible: parking_lot::RwLock<bool>,
    pub palette_visible: parking_lot::RwLock<bool>,
    pub viz_views: parking_lot::Mutex<std::collections::HashSet<String>>,
    pub mini_visible: parking_lot::RwLock<bool>,
    pub lyrics_changed: tokio::sync::Notify,
    pub discord_changed: tokio::sync::Notify,
    pub mini_card: parking_lot::RwLock<bool>,
    pub mini_position: parking_lot::RwLock<Option<tauri::PhysicalPosition<i32>>>,
}

impl Default for AppSharedState {
    fn default() -> Self {
        Self::new()
    }
}

impl PlayerState {
    pub fn same_track(&self, other: &Self) -> bool {
        self.video_id == other.video_id
            && self.has_track == other.has_track
            && self.is_ad == other.is_ad
            && self.title == other.title
            && self.artist == other.artist
    }
}

impl AppSharedState {
    pub async fn while_current<T>(
        &self,
        rx: &mut broadcast::Receiver<PlayerState>,
        track: &PlayerState,
        work: impl std::future::Future<Output = T>,
    ) -> Option<T> {
        tokio::pin!(work);
        loop {
            if !self.player.read().same_track(track) {
                return None;
            }
            tokio::select! {
                next = self.recv_player(rx) => {
                    if !next?.same_track(track) {
                        return None;
                    }
                }
                result = &mut work => return self.player.read().same_track(track).then_some(result),
            }
        }
    }

    pub async fn recv_player(
        &self,
        rx: &mut broadcast::Receiver<PlayerState>,
    ) -> Option<PlayerState> {
        match rx.recv().await {
            Ok(state) => Some(state),
            Err(broadcast::error::RecvError::Lagged(_)) => {
                *rx = rx.resubscribe();
                Some(self.player.read().clone())
            }
            Err(broadcast::error::RecvError::Closed) => None,
        }
    }

    pub fn mini_size(&self) -> (f64, f64) {
        if *self.mini_card.read() {
            (320.0, 430.0)
        } else {
            (340.0, 110.0)
        }
    }

    pub fn new() -> Self {
        let (player_tx, _) = broadcast::channel(64);
        Self {
            player: parking_lot::RwLock::new(PlayerState::default()),
            player_tx,
            nav: parking_lot::RwLock::new(NavState::default()),
            lyrics: parking_lot::RwLock::new(LyricsPayload::default()),
            updates: parking_lot::RwLock::new(UpdateStatus::default()),
            pending_settings_tab: parking_lot::RwLock::new(None),
            current_popover: parking_lot::RwLock::new(None),
            pending_pair_prompt: parking_lot::RwLock::new(None),
            pair_responders: parking_lot::Mutex::new(HashMap::new()),
            window_mode: Default::default(),
            lyrics_visible: parking_lot::RwLock::new(false),
            settings_visible: parking_lot::RwLock::new(false),
            palette_visible: parking_lot::RwLock::new(false),
            viz_views: Default::default(),
            mini_visible: Default::default(),
            lyrics_changed: Default::default(),
            discord_changed: Default::default(),
            mini_card: parking_lot::RwLock::new(false),
            mini_position: parking_lot::RwLock::new(None),
        }
    }
}

pub fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}
#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn lagged_receiver_skips_backlog_and_continues() {
        let shared = AppSharedState::new();
        let mut rx = shared.player_tx.subscribe();
        for n in 1..=100 {
            shared.player.write().updated_at = n;
            shared.player_tx.send(shared.player.read().clone()).unwrap();
        }
        assert_eq!(shared.recv_player(&mut rx).await.unwrap().updated_at, 100);
        shared.player.write().updated_at = 101;
        shared.player_tx.send(shared.player.read().clone()).unwrap();
        assert_eq!(shared.recv_player(&mut rx).await.unwrap().updated_at, 101);
    }

    #[test]
    fn mini_reopens_in_last_mode() {
        let state = AppSharedState::new();
        assert_eq!(state.mini_size(), (340.0, 110.0));
        *state.mini_card.write() = true;
        assert_eq!(state.mini_size(), (320.0, 430.0));
    }
}
