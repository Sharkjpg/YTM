pub mod appearance;
pub mod discord;
pub mod equalizer;
pub mod hotkeys;
pub mod http;
pub mod lyrics;
pub mod player_bar;
pub mod scrobbler;
pub mod sleep_timer;
pub mod sponsorblock;
pub mod stream_deck_api;
pub mod updater;

use crate::settings::SettingsStore;
use crate::state::{PluginInfo, SelectOption, SettingField, SettingValue};
use std::collections::{HashMap, HashSet};

pub struct PluginMeta {
    pub id: &'static str,
    pub name: &'static str,
    pub description: &'static str,
    pub default_enabled: bool,
    pub defaults: Vec<(&'static str, SettingValue)>,
    pub fields: Vec<SettingField>,
    pub secret_keys: Vec<&'static str>,
}

fn opt(value: &str, label: &str) -> SelectOption {
    SelectOption {
        value: value.to_string(),
        label: label.to_string(),
    }
}

fn bool_field(key: &str, label: &str, desc: Option<&str>) -> SettingField {
    SettingField::Boolean {
        key: key.to_string(),
        label: label.to_string(),
        description: desc.map(str::to_string),
    }
}

fn text_field(key: &str, label: &str, desc: Option<&str>, secret: bool) -> SettingField {
    SettingField::Text {
        key: key.to_string(),
        label: label.to_string(),
        description: desc.map(str::to_string),
        placeholder: None,
        secret: if secret { Some(true) } else { None },
    }
}

fn num_field(key: &str, label: &str, desc: Option<&str>, min: f64, max: f64) -> SettingField {
    SettingField::Number {
        key: key.to_string(),
        label: label.to_string(),
        description: desc.map(str::to_string),
        min: Some(min),
        max: Some(max),
        step: Some(1.0),
    }
}

fn range_field(key: &str, label: &str, min: f64, max: f64, step: f64, unit: Option<&str>) -> SettingField {
    SettingField::Range {
        key: key.to_string(),
        label: label.to_string(),
        description: None,
        min,
        max,
        step: Some(step),
        unit: unit.map(str::to_string),
    }
}

fn select_field(key: &str, label: &str, desc: Option<&str>, options: Vec<SelectOption>) -> SettingField {
    SettingField::Select {
        key: key.to_string(),
        label: label.to_string(),
        description: desc.map(str::to_string),
        options,
    }
}

pub fn builtin_metas() -> Vec<PluginMeta> {
    vec![
        PluginMeta {
            id: "stream-deck-api",
            name: "Stream Deck API",
            description: "Local HTTP & WebSocket server for Elgato Stream Deck control.",
            default_enabled: true,
            defaults: vec![
                ("port", SettingValue::Number(26538.0)),
                ("requireToken", SettingValue::Bool(true)),
                ("token", SettingValue::String(String::new())),
            ],
            fields: vec![
                num_field("port", "Port", Some("Localhost port (default 26538)"), 1024.0, 65535.0),
                text_field("token", "Pairing Token", Some("Auto-generated when paired"), true),
            ],
            secret_keys: vec!["token"],
        },
        PluginMeta {
            id: "tray",
            name: "System Tray",
            description: "Keep playing in the system tray when closing the window.",
            default_enabled: true,
            defaults: vec![
                ("minimizeOnClose", SettingValue::Bool(true)),
                ("startMinimized", SettingValue::Bool(false)),
            ],
            fields: vec![
                bool_field("minimizeOnClose", "Minimize to tray on close", None),
                bool_field("startMinimized", "Start minimized in tray", None),
            ],
            secret_keys: vec![],
        },
        PluginMeta {
            id: "mini-player",
            name: "Mini Player",
            description: "Compact floating player window.",
            default_enabled: true,
            defaults: vec![("alwaysOnTop", SettingValue::Bool(true))],
            fields: vec![bool_field("alwaysOnTop", "Always on top", None)],
            secret_keys: vec![],
        },
        PluginMeta {
            id: equalizer::PLUGIN_ID,
            name: "Equalizer",
            description: "10-band WebAudio equalizer with presets.",
            default_enabled: false,
            defaults: {
                let mut d = vec![
                    ("preset", SettingValue::String("flat".to_string())),
                    ("bassBoost", SettingValue::Number(0.0)),
                    ("boost", SettingValue::Number(100.0)),
                ];
                d.extend(equalizer::BAND_KEYS.iter().map(|k| (*k, SettingValue::Number(0.0))));
                d
            },
            fields: vec![select_field(
                "preset",
                "Preset",
                None,
                equalizer::EQ_PRESETS
                    .iter()
                    .map(|p| opt(p.id, p.label))
                    .chain(std::iter::once(opt("custom", "Custom")))
                    .collect(),
            )],
            secret_keys: vec![],
        },
        PluginMeta {
            id: "appearance",
            name: "Appearance & Themes",
            description: "Curated themes, dynamic album colors, custom backgrounds and a CSS editor. Open the Appearance tab to edit.",
            default_enabled: true,
            defaults: vec![
                ("mode", SettingValue::String("custom".to_string())),
                ("accent", SettingValue::String(String::new())),
                ("playerBar", SettingValue::String("glass".to_string())),
                ("fontScale", SettingValue::Number(100.0)),
                ("hideUpgrade", SettingValue::Bool(false)),
                ("hideSamples", SettingValue::Bool(false)),
                ("hideExplore", SettingValue::Bool(false)),
                ("hidePodcasts", SettingValue::Bool(false)),
                ("compactSidebar", SettingValue::Bool(false)),
                ("theme", SettingValue::String("midnight".to_string())),
                ("background", SettingValue::String("theme".to_string())),
                ("gradient", SettingValue::String("aurora".to_string())),
                ("imageFile", SettingValue::String(String::new())),
                ("blur", SettingValue::Number(18.0)),
                ("dim", SettingValue::Number(35.0)),
                ("glass", SettingValue::Number(40.0)),
                ("customCss", SettingValue::String(String::new())),
            ],
            fields: vec![],
            secret_keys: vec![],
        },
        PluginMeta {
            id: "enhancements",
            name: "Enhancements",
            description: "UI tweaks for YouTube Music (hide upgrade, compact sidebar).",
            default_enabled: true,
            defaults: vec![
                ("hideUpgrade", SettingValue::Bool(true)),
                ("compactSidebar", SettingValue::Bool(false)),
            ],
            fields: vec![
                bool_field("hideUpgrade", "Hide Upgrade button", None),
                bool_field("compactSidebar", "Compact sidebar", None),
            ],
            secret_keys: vec![],
        },
        PluginMeta {
            id: "lyrics",
            name: "Lyrics",
            description: "Synced lyrics via LRCLib with local cache.",
            default_enabled: true,
            defaults: vec![
                ("provider", SettingValue::String("lrclib".to_string())),
                ("autoOpen", SettingValue::Bool(false)),
            ],
            fields: vec![
                bool_field("autoOpen", "Open lyrics panel automatically", None),
            ],
            secret_keys: vec![],
        },
        PluginMeta {
            id: "playback-polish",
            name: "Playback Polish",
            description: "Remember window bounds, skip prompts, and minimize video RAM usage.",
            default_enabled: true,
            defaults: vec![
                ("rememberWindow", SettingValue::Bool(true)),
                ("dismissIdlePrompt", SettingValue::Bool(true)),
                ("lowVideoRam", SettingValue::Bool(true)),
                ("forceAudioOnly", SettingValue::Bool(false)),
            ],
            fields: vec![
                bool_field("rememberWindow", "Remember window size & position", None),
                bool_field("dismissIdlePrompt", "Dismiss 'Still watching?' prompts", None),
                bool_field("lowVideoRam", "Low-RAM video mode (144p stream, full audio)", Some("Cuts video decode memory by 5-10x while keeping full audio quality")),
                bool_field("forceAudioOnly", "Force audio-only (Song mode)", Some("Automatically switch Music Videos to Song/album-art mode when available")),
            ],
            secret_keys: vec![],
        },
        PluginMeta {
            id: "visualizer",
            name: "Visualizer",
            description: "Audio frequency visualizer in the lyrics view.",
            default_enabled: false,
            defaults: vec![("style", SettingValue::String("bars".to_string()))],
            fields: vec![select_field(
                "style",
                "Style",
                None,
                vec![opt("bars", "Bars"), opt("wave", "Wave")],
            )],
            secret_keys: vec![],
        },
        PluginMeta {
            id: "sleep-timer",
            name: "Sleep Timer",
            description: "Pause playback or close app after a countdown.",
            default_enabled: true,
            defaults: vec![
                ("minutes", SettingValue::Number(30.0)),
                ("duration", SettingValue::String("30".to_string())),
                ("customMinutes", SettingValue::Number(45.0)),
                ("afterAction", SettingValue::String("pause".to_string())),
            ],
            fields: vec![num_field("minutes", "Default duration (minutes)", None, 1.0, 480.0)],
            secret_keys: vec![],
        },
        PluginMeta {
            id: "sound",
            name: "Sound & Normalization",
            description: "Playback speed and volume normalization.",
            default_enabled: false,
            defaults: vec![
                ("speed", SettingValue::Number(1.0)),
                ("normalize", SettingValue::Bool(false)),
            ],
            fields: vec![
                range_field("speed", "Playback speed", 0.5, 2.0, 0.05, Some("x")),
                bool_field("normalize", "Volume normalization", None),
            ],
            secret_keys: vec![],
        },
        PluginMeta {
            id: "sponsorblock",
            name: "SponsorBlock",
            description: "Automatically skip non-music segments in music videos.",
            default_enabled: true,
            defaults: vec![("skipMusicOfftopic", SettingValue::Bool(true))],
            fields: vec![bool_field("skipMusicOfftopic", "Skip non-music sections", None)],
            secret_keys: vec![],
        },
        PluginMeta {
            id: "discord",
            name: "Discord Rich Presence",
            description: "Show the current track on your Discord profile.",
            default_enabled: true,
            defaults: vec![
                ("appId", SettingValue::String("1299449437820223548".to_string())),
                ("showButton", SettingValue::Bool(true)),
            ],
            fields: vec![
                text_field("appId", "Discord Application ID", None, false),
                bool_field("showButton", "Show 'Listen on YouTube Music' button", None),
            ],
            secret_keys: vec![],
        },
        PluginMeta {
            id: "scrobbler",
            name: "Scrobbler",
            description: "Scrobble played tracks to Last.fm or ListenBrainz.",
            default_enabled: false,
            defaults: vec![
                ("service", SettingValue::String("lastfm".to_string())),
                ("apiKey", SettingValue::String(String::new())),
                ("apiSecret", SettingValue::String(String::new())),
                ("sessionKey", SettingValue::String(String::new())),
                ("listenbrainzToken", SettingValue::String(String::new())),
            ],
            fields: vec![
                select_field(
                    "service",
                    "Service",
                    None,
                    vec![opt("lastfm", "Last.fm"), opt("listenbrainz", "ListenBrainz")],
                ),
                text_field("apiKey", "Last.fm API Key", None, false),
                text_field("apiSecret", "Last.fm API Secret", None, true),
                text_field("sessionKey", "Last.fm Session Key", None, true),
                text_field("listenbrainzToken", "ListenBrainz User Token", None, true),
            ],
            secret_keys: vec!["apiSecret", "sessionKey", "listenbrainzToken"],
        },
        PluginMeta {
            id: "hotkeys",
            name: "Global Hotkeys",
            description: "System-wide keyboard shortcuts.",
            default_enabled: true,
            defaults: hotkeys::GLOBAL_DEFAULTS
                .iter()
                .map(|(id, accel)| (*id, SettingValue::String(accel.to_string())))
                .collect(),
            fields: vec![],
            secret_keys: vec![],
        },
        PluginMeta {
            id: "app-shortcuts",
            name: "App Shortcuts",
            description: "In-app keyboard shortcuts.",
            default_enabled: true,
            defaults: vec![],
            fields: vec![],
            secret_keys: vec![],
        },
        PluginMeta {
            id: player_bar::PLUGIN_ID,
            name: "Player Bar Buttons",
            description: "Quick buttons for add-ons on the bottom player bar.",
            default_enabled: true,
            defaults: player_bar::BAR_ADDONS
                .iter()
                .map(|a| (a.key, SettingValue::Bool(true)))
                .collect(),
            fields: vec![],
            secret_keys: vec![],
        },
        PluginMeta {
            id: "notifications",
            name: "Track Notifications",
            description: "Show a notification when the track changes.",
            default_enabled: false,
            defaults: vec![("onlyWhenUnfocused", SettingValue::Bool(true))],
            fields: vec![bool_field("onlyWhenUnfocused", "Only when window is unfocused", None)],
            secret_keys: vec![],
        },
        PluginMeta {
            id: "other-devices",
            name: "Other Devices",
            description: "Discover and control playback across local devices.",
            default_enabled: false,
            defaults: vec![],
            fields: vec![],
            secret_keys: vec![],
        },
    ]
}

pub fn collect_secret_keys() -> HashMap<String, HashSet<String>> {
    let mut out = HashMap::new();
    for m in builtin_metas() {
        if !m.secret_keys.is_empty() {
            out.insert(
                m.id.to_string(),
                m.secret_keys.into_iter().map(str::to_string).collect(),
            );
        }
    }
    out
}

/// Plugins whose settings are free-form (the Appearance editor, shortcut maps, lyrics view options, player-bar
/// switches): any key is accepted there, with sane values. Every other plugin only takes the keys it declares.
const OPEN_KEY_PLUGINS: &[&str] = &["appearance", "hotkeys", "app-shortcuts", "lyrics", player_bar::PLUGIN_ID];
const MAX_KEY_LEN: usize = 64;
const MAX_STRING_LEN: usize = 50_000;

fn field_key_type(f: &SettingField) -> Option<(&str, SettingValue)> {
    match f {
        SettingField::Boolean { key, .. } => Some((key, SettingValue::Bool(false))),
        SettingField::Number { key, .. } | SettingField::Range { key, .. } => Some((key, SettingValue::Number(0.0))),
        SettingField::Text { key, .. } | SettingField::Select { key, .. } => Some((key, SettingValue::String(String::new()))),
        SettingField::Action { .. } | SettingField::Section { .. } => None,
    }
}

fn same_type(a: &SettingValue, b: &SettingValue) -> bool {
    std::mem::discriminant(a) == std::mem::discriminant(b)
}

/// Validates a settings patch from the UI or a backup: the plugin must exist; known keys must keep their value
/// type; unknown keys are dropped unless the plugin's settings are free-form; numbers must be finite and strings
/// bounded. Returns None for an unknown plugin.
pub fn sanitize_patch(id: &str, patch: HashMap<String, SettingValue>) -> Option<HashMap<String, SettingValue>> {
    let meta = builtin_metas().into_iter().find(|m| m.id == id)?;
    let mut known: HashMap<&str, SettingValue> = meta.defaults.iter().map(|(k, v)| (*k, v.clone())).collect();
    for f in &meta.fields {
        if let Some((k, v)) = field_key_type(f) {
            known.entry(k).or_insert(v);
        }
    }
    let open = OPEN_KEY_PLUGINS.contains(&id);
    Some(
        patch
            .into_iter()
            .filter(|(k, v)| {
                if k.is_empty() || k.len() > MAX_KEY_LEN {
                    return false;
                }
                let value_ok = match v {
                    SettingValue::Number(n) => n.is_finite(),
                    SettingValue::String(s) => s.len() <= MAX_STRING_LEN,
                    SettingValue::Bool(_) => true,
                };
                value_ok
                    && match known.get(k.as_str()) {
                        Some(default) => same_type(default, v),
                        None => open,
                    }
            })
            .collect(),
    )
}

pub fn plugin_exists(id: &str) -> bool {
    builtin_metas().iter().any(|m| m.id == id)
}

/// Effective settings of every plugin (defaults overlaid with the saved values), unmasked.
pub fn effective_settings(store: &SettingsStore) -> Vec<(String, bool, HashMap<String, SettingValue>)> {
    builtin_metas()
        .into_iter()
        .map(|meta| {
            let rec = store.get_plugin(meta.id);
            let mut settings: HashMap<String, SettingValue> =
                meta.defaults.into_iter().map(|(k, v)| (k.to_string(), v)).collect();
            settings.extend(rec.settings.unwrap_or_default());
            (meta.id.to_string(), rec.enabled.unwrap_or(meta.default_enabled), settings)
        })
        .collect()
}

pub fn list_plugins(
    store: &SettingsStore,
    mask_secrets: bool,
    status_of: &dyn Fn(&str) -> HashMap<String, SettingValue>,
) -> Vec<PluginInfo> {
    builtin_metas()
        .into_iter()
        .map(|meta| {
            let rec = store.get_plugin(meta.id);
            let enabled = rec.enabled.unwrap_or(meta.default_enabled);
            let mut settings = HashMap::new();
            for (k, v) in meta.defaults {
                settings.insert(k.to_string(), v);
            }
            if let Some(saved) = rec.settings {
                for (k, v) in saved {
                    settings.insert(k, v);
                }
            }
            if mask_secrets {
                for sk in &meta.secret_keys {
                    if let Some(SettingValue::String(val)) = settings.get_mut(*sk) {
                        if !val.is_empty() {
                            *val = "••••••••".to_string();
                        }
                    }
                }
            }
            PluginInfo {
                id: meta.id.to_string(),
                name: meta.name.to_string(),
                description: meta.description.to_string(),
                enabled,
                settings,
                fields: meta.fields,
                status: status_of(meta.id),
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_patch_checks_plugin_keys_and_types() {
        assert!(sanitize_patch("no-such-plugin", HashMap::new()).is_none());
        let patch = HashMap::from([
            ("port".to_string(), SettingValue::Number(3000.0)),
            ("requireToken".to_string(), SettingValue::Bool(false)),
            ("bogus".to_string(), SettingValue::Bool(true)),
            ("token".to_string(), SettingValue::Number(1.0)),
        ]);
        let clean = sanitize_patch("stream-deck-api", patch).unwrap();
        assert_eq!(clean.len(), 2);
        assert!(clean.contains_key("port") && clean.contains_key("requireToken"));
        let open = sanitize_patch("appearance", HashMap::from([("anything".to_string(), SettingValue::Bool(true))])).unwrap();
        assert_eq!(open.len(), 1);
        let nan = sanitize_patch("equalizer", HashMap::from([("band0".to_string(), SettingValue::Number(f64::NAN))])).unwrap();
        assert!(nan.is_empty());
    }
}
