//! System-wide hotkeys (the "hotkeys" plugin). Mirrors src/shared/shortcuts.ts (GLOBAL_SHORTCUTS) and the rules in
//! src/shared/accelerators.ts: a hotkey needs a modifier, except media keys and the function keys F1-F24, which may
//! be bound on their own ("F7").

use crate::commands::{palette_open, win_toggle_mini, BackendCtx};
use crate::plugins::stream_deck_api::exec_ytm_command;
use crate::settings::SettingsStore;
use crate::state::SettingValue;
use parking_lot::Mutex;
use serde_json::json;
use std::collections::{BTreeMap, HashMap};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use tauri::{AppHandle, Manager};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutEvent, ShortcutState};

pub const PLUGIN_ID: &str = "hotkeys";

/// (action id, default accelerator). Keep in sync with GLOBAL_SHORTCUTS in src/shared/shortcuts.ts.
pub const GLOBAL_DEFAULTS: &[(&str, &str)] = &[
    ("playPause", "Ctrl+Alt+Space"),
    ("next", "Ctrl+Alt+Right"),
    ("previous", "Ctrl+Alt+Left"),
    ("volumeUp", "Ctrl+Alt+Up"),
    ("volumeDown", "Ctrl+Alt+Down"),
    ("mute", "Ctrl+Alt+End"),
    ("like", "Ctrl+Alt+L"),
    ("dislike", "Ctrl+Alt+D"),
    ("toggleMini", "Ctrl+Alt+M"),
    ("toggleWindow", "Ctrl+Alt+Y"),
    ("focusPalette", "Ctrl+Alt+K"),
];

#[derive(Default)]
pub struct HotkeyState {
    /// shortcut id -> action id, for what is currently registered.
    bound: Mutex<HashMap<u32, String>>,
    /// action id -> why it is not registered (shown under the shortcut in Settings).
    problems: Mutex<BTreeMap<String, String>>,
    /// True while Settings records a key, so pressing a bound combination records it instead of firing it.
    suspended: AtomicBool,
    /// Bumped on every suspend so a stale auto-resume timer does nothing.
    suspend_gen: Mutex<u64>,
}

impl HotkeyState {
    pub fn problems_json(&self) -> String {
        serde_json::to_string(&*self.problems.lock()).unwrap_or_else(|_| "{}".into())
    }
}

fn is_modifier(part: &str) -> bool {
    matches!(
        part.to_ascii_lowercase().as_str(),
        "ctrl" | "control" | "alt" | "option" | "shift" | "super" | "meta" | "win" | "cmd" | "command" | "commandorcontrol" | "cmdorctrl"
    )
}

fn is_function_key(key: &str) -> bool {
    let k = key.to_ascii_uppercase();
    k.strip_prefix('F')
        .and_then(|n| n.parse::<u8>().ok())
        .map(|n| (1..=24).contains(&n) && !k[1..].starts_with('0'))
        .unwrap_or(false)
}

fn is_media_key(key: &str) -> bool {
    matches!(
        key.to_ascii_lowercase().as_str(),
        "mediaplaypause" | "medianexttrack" | "mediaprevioustrack" | "mediastop" | "volumeup" | "volumedown" | "volumemute"
    )
}

/// Translates the app's canonical accelerator ("Ctrl+Alt+Space", "F7", "MediaNextTrack") into a registrable shortcut.
pub fn parse_accelerator(accel: &str) -> Result<Shortcut, String> {
    let parts: Vec<&str> = accel.split('+').map(str::trim).filter(|p| !p.is_empty()).collect();
    let keys: Vec<&str> = parts.iter().copied().filter(|p| !is_modifier(p)).collect();
    if keys.len() != 1 {
        return Err(format!("\"{accel}\" is not a valid shortcut"));
    }
    let key = keys[0];
    let has_mod = parts.len() > 1;
    if !has_mod && !is_function_key(key) && !is_media_key(key) {
        return Err(format!(
            "\"{accel}\" needs a modifier such as Ctrl or Alt (only F1-F24 and media keys work on their own)"
        ));
    }
    // Names global-hotkey spells differently from Electron-style accelerators.
    let translated: Vec<String> = parts
        .iter()
        .map(|p| match p.to_ascii_lowercase().as_str() {
            "win" | "meta" => "Super".to_string(),
            "medianexttrack" => "MediaTrackNext".to_string(),
            "mediaprevioustrack" => "MediaTrackPrevious".to_string(),
            "plus" => "Equal".to_string(),
            _ => p.to_string(),
        })
        .collect();
    translated
        .join("+")
        .parse::<Shortcut>()
        .map_err(|_| format!("\"{accel}\" cannot be used as a global hotkey"))
}

fn configured(settings: &SettingsStore) -> (bool, Vec<(String, String)>) {
    let rec = settings.get_plugin(PLUGIN_ID);
    let enabled = rec.enabled.unwrap_or(true);
    let saved = rec.settings.unwrap_or_default();
    let list = GLOBAL_DEFAULTS
        .iter()
        .map(|(id, def)| {
            let value = match saved.get(*id) {
                Some(SettingValue::String(s)) => s.clone(),
                _ => def.to_string(),
            };
            (id.to_string(), value)
        })
        .collect();
    (enabled, list)
}

/// (Re)registers every configured hotkey. Called at startup and whenever the hotkeys plugin changes.
pub fn apply(app: &AppHandle) {
    let Some(ctx) = app.try_state::<BackendCtx>() else { return };
    let state = &ctx.hotkeys;
    let gs = app.global_shortcut();
    let _ = gs.unregister_all();
    let mut bound = HashMap::new();
    let mut problems = BTreeMap::new();
    let (enabled, list) = configured(&ctx.settings);

    if enabled && !state.suspended.load(Ordering::SeqCst) {
        let mut owner: HashMap<u32, String> = HashMap::new();
        for (action, accel) in list {
            if accel.trim().is_empty() {
                continue;
            }
            let shortcut = match parse_accelerator(&accel) {
                Ok(s) => s,
                Err(e) => {
                    problems.insert(action, e);
                    continue;
                }
            };
            if let Some(other) = owner.get(&shortcut.id()) {
                problems.insert(action, format!("{accel} is already used for {other}"));
                continue;
            }
            match gs.register(shortcut) {
                Ok(()) => {
                    owner.insert(shortcut.id(), action.clone());
                    bound.insert(shortcut.id(), action);
                }
                Err(_) => {
                    problems.insert(action, format!("{accel} is taken by Windows or another program"));
                }
            }
        }
    }
    *state.bound.lock() = bound;
    *state.problems.lock() = problems;
}

/// Settings is recording a key: stop firing until it resumes (or 30 s pass).
pub fn suspend(app: &AppHandle) {
    let Some(ctx) = app.try_state::<BackendCtx>() else { return };
    let state = &ctx.hotkeys;
    state.suspended.store(true, Ordering::SeqCst);
    let gen = {
        let mut g = state.suspend_gen.lock();
        *g += 1;
        *g
    };
    let _ = app.global_shortcut().unregister_all();
    state.bound.lock().clear();
    let app2 = app.clone();
    let state2 = state.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(30));
        if *state2.suspend_gen.lock() == gen && state2.suspended.swap(false, Ordering::SeqCst) {
            apply(&app2);
        }
    });
}

pub fn resume(app: &AppHandle) {
    let Some(ctx) = app.try_state::<BackendCtx>() else { return };
    ctx.hotkeys.suspended.store(false, Ordering::SeqCst);
    apply(app);
}

fn show_main(app: &AppHandle) {
    if let Some(w) = app.get_window("main") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}

/// Global-shortcut plugin handler: runs the action bound to the pressed shortcut.
pub fn on_shortcut(app: &AppHandle, shortcut: &Shortcut, event: ShortcutEvent) {
    if event.state != ShortcutState::Pressed {
        return;
    }
    let Some(ctx) = app.try_state::<BackendCtx>() else { return };
    let Some(action) = ctx.hotkeys.bound.lock().get(&shortcut.id()).cloned() else { return };
    let volume = ctx.shared.player.read().volume as f64;
    match action.as_str() {
        "playPause" => exec_ytm_command(app, json!({ "type": "toggle" })),
        "next" => exec_ytm_command(app, json!({ "type": "next" })),
        "previous" => exec_ytm_command(app, json!({ "type": "previous" })),
        "volumeUp" => exec_ytm_command(app, json!({ "type": "setVolume", "volume": (volume + 5.0).min(100.0) })),
        "volumeDown" => exec_ytm_command(app, json!({ "type": "setVolume", "volume": (volume - 5.0).max(0.0) })),
        "mute" => {
            let muted = ctx.shared.player.read().is_muted;
            exec_ytm_command(app, json!({ "type": if muted { "unmute" } else { "mute" } }));
        }
        "like" => exec_ytm_command(app, json!({ "type": "like" })),
        "dislike" => exec_ytm_command(app, json!({ "type": "dislike" })),
        "toggleMini" => win_toggle_mini(app.clone(), ctx),
        "toggleWindow" => {
            if let Some(w) = app.get_window("main") {
                let visible = w.is_visible().unwrap_or(false) && !w.is_minimized().unwrap_or(false);
                if visible && w.is_focused().unwrap_or(false) {
                    let _ = w.hide();
                } else {
                    show_main(app);
                }
            }
        }
        "focusPalette" => {
            show_main(app);
            palette_open(app.clone(), ctx);
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bare_function_keys_are_allowed() {
        assert!(parse_accelerator("F7").is_ok());
        assert!(parse_accelerator("F8").is_ok());
        assert!(parse_accelerator("F24").is_ok());
        assert!(parse_accelerator("Shift+F7").is_ok());
        assert!(parse_accelerator("F25").is_err());
        assert!(parse_accelerator("F0").is_err());
    }

    #[test]
    fn other_bare_keys_need_a_modifier() {
        assert!(parse_accelerator("M").is_err());
        assert!(parse_accelerator("Space").is_err());
        assert!(parse_accelerator("MediaNextTrack").is_ok());
        assert!(parse_accelerator("MediaPreviousTrack").is_ok());
        assert!(parse_accelerator("VolumeUp").is_ok());
    }

    #[test]
    fn every_default_parses_and_is_unique() {
        let mut ids = std::collections::HashSet::new();
        for (action, accel) in GLOBAL_DEFAULTS {
            let s = parse_accelerator(accel).unwrap_or_else(|e| panic!("{action}: {e}"));
            assert!(ids.insert(s.id()), "{action} duplicates another default");
        }
        assert!(parse_accelerator("Super+Alt+P").is_ok());
        assert_ne!(parse_accelerator("Ctrl+F7").unwrap().id(), parse_accelerator("F7").unwrap().id());
    }
}
