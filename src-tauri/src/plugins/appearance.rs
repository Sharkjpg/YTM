use crate::plugins::equalizer;
use crate::settings::SettingsStore;
use crate::state::SettingValue;
use std::collections::HashMap;
use tauri::{AppHandle, Manager};

pub struct ThemePalette {
    pub id: &'static str,
    pub bg: &'static str,
    pub surface: &'static str,
    pub surface2: &'static str,
    pub line: &'static str,
    pub fg: &'static str,
    pub muted: &'static str,
    pub accent: &'static str,
    pub glassy: bool,
}

pub const THEMES: &[ThemePalette] = &[
    ThemePalette {
        id: "midnight",
        bg: "#000000",
        surface: "#0a0a0a",
        surface2: "#141414",
        line: "#1f1f22",
        fg: "#f5f5f7",
        muted: "#8a8a93",
        accent: "#ff3d5a",
        glassy: false,
    },
    ThemePalette {
        id: "obsidian",
        bg: "#0d0f12",
        surface: "#1b2027",
        surface2: "#242b34",
        line: "rgba(255,255,255,0.09)",
        fg: "#eef1f6",
        muted: "#8d97a6",
        accent: "#8ab4ff",
        glassy: true,
    },
    ThemePalette {
        id: "synthwave",
        bg: "#120a24",
        surface: "#1f1042",
        surface2: "#2b1658",
        line: "rgba(255,47,208,0.22)",
        fg: "#f6eaff",
        muted: "#a58bd3",
        accent: "#ff2fd0",
        glassy: true,
    },
    ThemePalette {
        id: "vinyl",
        bg: "#140e0a",
        surface: "#221710",
        surface2: "#2e2016",
        line: "#3a281b",
        fg: "#f5e8d6",
        muted: "#a88d73",
        accent: "#ffb347",
        glassy: false,
    },
    ThemePalette {
        id: "ambient",
        bg: "#08080c",
        surface: "#13131a",
        surface2: "#1b1b25",
        line: "rgba(255,255,255,0.09)",
        fg: "#f4f4f8",
        muted: "#9a9aae",
        accent: "#ff7a59",
        glassy: true,
    },
    ThemePalette {
        id: "classic",
        bg: "#030303",
        surface: "#161616",
        surface2: "#212121",
        line: "rgba(255,255,255,0.1)",
        fg: "#ffffff",
        muted: "#aaaaaa",
        accent: "#ff0000",
        glassy: false,
    },
];

fn resolve_theme(mode: &str, theme_id: &str) -> &'static ThemePalette {
    let target = match mode {
        "album" => "ambient",
        "oled" => "midnight",
        "classic" => "classic",
        _ => theme_id,
    };
    THEMES.iter().find(|t| t.id == target).unwrap_or(&THEMES[0])
}

fn str_val<'a>(map: &'a HashMap<String, SettingValue>, key: &str, default: &'a str) -> &'a str {
    match map.get(key) {
        Some(SettingValue::String(s)) if !s.is_empty() => s.as_str(),
        _ => default,
    }
}

fn bool_val(map: &HashMap<String, SettingValue>, key: &str, default: bool) -> bool {
    match map.get(key) {
        Some(SettingValue::Bool(b)) => *b,
        _ => default,
    }
}

fn num_val(map: &HashMap<String, SettingValue>, key: &str, default: f64) -> f64 {
    match map.get(key) {
        Some(SettingValue::Number(n)) => *n,
        _ => default,
    }
}

/// "#rrggbb" to rgba(); anything else (including a user-typed accent with non-ASCII characters, which must not
/// be sliced at byte offsets) falls back to the default accent.
fn hex_rgba(hex: &str, alpha: f64) -> String {
    let h = hex.trim().trim_start_matches('#');
    let channel = |range: std::ops::Range<usize>| h.get(range).and_then(|c| u8::from_str_radix(c, 16).ok());
    if h.len() == 6 && h.is_ascii() {
        if let (Some(r), Some(g), Some(b)) = (channel(0..2), channel(2..4), channel(4..6)) {
            return format!("rgba({r},{g},{b},{:.3})", alpha);
        }
    }
    format!("rgba(255,61,90,{:.3})", alpha)
}

pub fn get_appearance_vars(settings: &SettingsStore) -> HashMap<String, String> {
    let rec = settings.get_plugin("appearance");
    let map = rec.settings.unwrap_or_default();
    let mode = str_val(&map, "mode", "custom");
    let theme_id = str_val(&map, "theme", "midnight");
    let theme = resolve_theme(mode, theme_id);
    let accent = str_val(&map, "accent", theme.accent);

    let mut vars = HashMap::new();
    vars.insert("--color-bg".to_string(), theme.bg.to_string());
    vars.insert("--color-panel".to_string(), theme.surface.to_string());
    vars.insert("--color-panel-2".to_string(), theme.surface2.to_string());
    vars.insert("--color-line".to_string(), theme.line.to_string());
    vars.insert("--color-fg".to_string(), theme.fg.to_string());
    vars.insert("--color-muted".to_string(), theme.muted.to_string());
    vars.insert("--color-accent".to_string(), accent.to_string());
    vars
}

pub fn apply_ytm_styles(app: &AppHandle, settings: &SettingsStore) {
    let Some(wv) = app.get_webview("ytm") else {
        return;
    };

    let app_rec = settings.get_plugin("appearance");
    let app_enabled = app_rec.enabled.unwrap_or(true);
    let map = app_rec.settings.unwrap_or_default();
    let mode = str_val(&map, "mode", "custom");
    let theme_id = str_val(&map, "theme", "midnight");
    let theme = resolve_theme(mode, theme_id);
    let accent = str_val(&map, "accent", theme.accent);
    let player_bar = str_val(&map, "playerBar", "glass");
    let glass = num_val(&map, "glass", 40.0).clamp(0.0, 100.0);
    let alpha = (1.0 - 0.88 * (glass / 100.0 + if theme.glassy { 0.12 } else { 0.0 }).min(1.0)).max(0.08);
    let ytm_surface = if glass > 0.0 {
        hex_rgba(theme.surface, alpha)
    } else {
        theme.surface.to_string()
    };
    let glow = hex_rgba(accent, 0.35);

    let hide_upgrade = bool_val(&map, "hideUpgrade", false);
    let hide_samples = bool_val(&map, "hideSamples", false);
    let hide_explore = bool_val(&map, "hideExplore", false);
    let hide_podcasts = bool_val(&map, "hidePodcasts", false);
    let compact_sidebar = bool_val(&map, "compactSidebar", false);
    let custom_css = str_val(&map, "customCss", "");

    let mut css = String::new();
    if app_enabled {
        css.push_str(&format!(
            ":root {{ --ytmd-bg: {}; --ytmd-surface: {}; --ytmd-line: {}; --ytmd-fg: {}; --ytmd-muted: {}; --ytm-accent: {}; --ytm-glow: {}; --ytm-surface: {}; }}\n",
            theme.bg, theme.surface, theme.line, theme.fg, theme.muted, accent, glow, ytm_surface
        ));
        css.push_str("html, body, ytmusic-app { background: var(--ytmd-bg) !important; }\n");
        if player_bar == "glass" {
            css.push_str(
                ":is(ytmusic-player-bar, ytmusic-miniplayer) { left: 12px !important; right: 12px !important; bottom: 10px !important; width: auto !important; border-radius: 14px !important; border: 1px solid var(--ytmd-line) !important; overflow: visible !important; background: color-mix(in srgb, var(--ytm-surface) 35%, var(--ytmd-surface)) !important; -webkit-backdrop-filter: blur(20px) saturate(1.35) !important; backdrop-filter: blur(20px) saturate(1.35) !important; box-shadow: 0 6px 20px rgba(0,0,0,.32) !important; }\n\
                 ytmusic-player-bar #progress-bar { left: 18px !important; right: 18px !important; width: auto !important; --paper-slider-height: 3px; --paper-slider-active-color: var(--ytm-accent); --paper-slider-knob-color: var(--ytm-accent); }\n\
                 ytmusic-player-bar #progress-bar:hover { --paper-slider-height: 5px; }\n",
            );
        }
        css.push_str(include_str!("../../../src/shared/player-bar.css"));
        css.push_str(
            "* { scrollbar-width: thin !important; scrollbar-color: transparent transparent !important; }\n\
             *:hover { scrollbar-color: rgba(255,255,255,0.28) transparent !important; }\n",
        );
        if compact_sidebar {
            css.push_str("ytmusic-guide-entry-renderer tp-yt-paper-item, ytmusic-guide-entry-renderer #items { min-height: 36px !important; }\n");
        }
        if hide_upgrade {
            css.push_str("ytmusic-pivot-bar-item-renderer[tab-id=\"SPunlimited\"], ytmusic-nav-bar a[href*=\"music_premium\"], ytmusic-mealbar-promo-renderer { display: none !important; }\n");
        }
        if hide_samples {
            css.push_str("ytmusic-guide-entry-renderer a[href*=\"samples\"] { display: none !important; }\n");
        }
        if hide_explore {
            css.push_str("ytmusic-guide-entry-renderer a[href*=\"explore\"] { display: none !important; }\n");
        }
        if hide_podcasts {
            css.push_str("ytmusic-guide-entry-renderer a[href*=\"podcasts\"] { display: none !important; }\n");
        }
        if !custom_css.is_empty() {
            css.push_str(custom_css);
        }
    }

    if let Ok(json_css) = serde_json::to_string(&css) {
        let js = format!("window.__ytmdApplyCss && window.__ytmdApplyCss('main', {});", json_css);
        let _ = wv.eval(&js);
    }

    let pp = settings.get_plugin("playback-polish");
    let pp_enabled = pp.enabled.unwrap_or(true);
    let pp_map = pp.settings.unwrap_or_default();
    let low_video_ram = pp_enabled && matches!(pp_map.get("lowVideoRam"), None | Some(SettingValue::Bool(true)));
    let force_audio = pp_enabled && matches!(pp_map.get("forceAudioOnly"), Some(SettingValue::Bool(true)));
    // "Dismiss 'Are you still there?'" (Playback polish, on by default): the bridge only clicks the prompt away when asked.
    let dismiss_idle = pp_enabled && !matches!(pp_map.get("dismissIdlePrompt"), Some(SettingValue::Bool(false)));
    let vm_js = format!(
        "window.__ytmdSetVideoMode && window.__ytmdSetVideoMode({{ lowVideoRam: {}, forceAudioOnly: {}, dismissIdlePrompt: {} }});",
        low_video_ram, force_audio, dismiss_idle
    );
    let _ = wv.eval(&vm_js);

    // Sync audio-graph (equalizer + normalization + speed + visualizer)
    let eq = settings.get_plugin(equalizer::PLUGIN_ID);
    let eq_enabled = eq.enabled.unwrap_or(false);
    let eq_values = equalizer::values(&eq.settings.unwrap_or_default());
    let gains = eq_values.gains.iter().map(|g| format!("{g}")).collect::<Vec<_>>().join(",");
    let snd = settings.get_plugin("sound");
    let snd_enabled = snd.enabled.unwrap_or(false);
    let speed = if snd_enabled {
        snd.settings
            .as_ref()
            .and_then(|m| match m.get("speed") {
                Some(SettingValue::Number(n)) => Some(*n),
                _ => None,
            })
            .unwrap_or(1.0)
    } else {
        1.0
    };
    // "Volume normalization" (sound plugin): per-track loudness normalization in ytm_bridge.js.
    let normalize = snd_enabled
        && matches!(
            snd.settings.as_ref().and_then(|m| m.get("normalize")),
            Some(SettingValue::Bool(true))
        );
    let viz_enabled = settings.get_plugin("visualizer").enabled.unwrap_or(false);
    let ag_js = format!(
        "window.__ytmdSetAudio && window.__ytmdSetAudio({{ eqEnabled: {}, eqPreset: {}, gains: [{}], bassBoost: {}, boost: {}, speed: {}, vizEnabled: {}, normalize: {} }});",
        eq_enabled,
        serde_json::to_string(&eq_values.preset).unwrap_or_else(|_| "\"flat\"".to_string()),
        gains,
        eq_values.bass_boost,
        eq_values.boost,
        speed,
        viz_enabled,
        normalize
    );
    let _ = wv.eval(&ag_js);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hex_rgba_parses_hex_and_never_panics_on_other_input() {
        assert_eq!(hex_rgba("#ff8000", 0.5), "rgba(255,128,0,0.500)");
        assert_eq!(hex_rgba(" 00ff00 ", 1.0), "rgba(0,255,0,1.000)");
        let fallback = "rgba(255,61,90,0.350)";
        assert_eq!(hex_rgba("#zzzzzz", 0.35), fallback);
        assert_eq!(hex_rgba("#ff0", 0.35), fallback);
        // Six bytes that are not six characters: slicing them at byte offsets used to panic.
        assert_eq!(hex_rgba("#0\u{e9}000", 0.35), fallback);
        assert_eq!(hex_rgba("#\u{1F600}00", 0.35), fallback);
        assert_eq!(hex_rgba("ab\u{e9}cd", 0.35), fallback);
    }
}
