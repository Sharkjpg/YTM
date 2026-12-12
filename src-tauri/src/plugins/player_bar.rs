//! Add-on buttons on YouTube Music's bottom player bar (the "player-bar" plugin). A button shows when its add-on is
//! enabled AND its "show on player bar" switch (a setting of this plugin) is on. Keep BAR_ADDONS in sync with
//! src/shared/player-bar.ts, which drives the Add-ons tab in Settings.

use crate::plugins::builtin_metas;
use crate::settings::SettingsStore;
use crate::state::SettingValue;
use serde_json::json;
use tauri::{AppHandle, Manager};

pub const PLUGIN_ID: &str = "player-bar";

pub struct BarAddon {
    /// Setting key in the player-bar plugin, and the action the page sends back when the button is clicked.
    pub key: &'static str,
    /// Add-on plugins that make the button useful; it shows when any of them is enabled.
    pub plugins: &'static [&'static str],
}

pub const BAR_ADDONS: &[BarAddon] = &[
    BarAddon { key: "lyrics", plugins: &["lyrics"] },
    BarAddon { key: "equalizer", plugins: &["equalizer", "sound"] },
    BarAddon { key: "sleepTimer", plugins: &["sleep-timer"] },
    BarAddon { key: "miniPlayer", plugins: &["mini-player"] },
];

fn plugin_enabled(settings: &SettingsStore, id: &str) -> bool {
    let default = builtin_metas()
        .into_iter()
        .find(|m| m.id == id)
        .map(|m| m.default_enabled)
        .unwrap_or(false);
    settings.get_plugin(id).enabled.unwrap_or(default)
}

/// Keys of the buttons that should be on the bar right now.
pub fn visible_buttons(settings: &SettingsStore) -> Vec<&'static str> {
    if !plugin_enabled(settings, PLUGIN_ID) {
        return vec![];
    }
    let saved = settings.get_plugin(PLUGIN_ID).settings.unwrap_or_default();
    BAR_ADDONS
        .iter()
        .filter(|a| !matches!(saved.get(a.key), Some(SettingValue::Bool(false))))
        .filter(|a| a.plugins.iter().any(|p| plugin_enabled(settings, p)))
        .map(|a| a.key)
        .collect()
}

/// Pushes the current button set into the YouTube Music page.
pub fn apply(app: &AppHandle, settings: &SettingsStore) {
    let Some(ytm) = app.get_webview("ytm") else { return };
    let cfg = json!({ "buttons": visible_buttons(settings) });
    let _ = ytm.eval(&format!("window.__ytmdSetBar && window.__ytmdSetBar({cfg});"));
}
