//! Equalizer settings (port of src/plugins/equalizer/presets.ts + the preset/custom logic of its index.ts).
//! Keep EQ_PRESETS in sync with that file and with ytm_bridge.js.

use crate::state::SettingValue;
use std::collections::HashMap;

pub const PLUGIN_ID: &str = "equalizer";
pub const BAND_COUNT: usize = 10;
pub const MAX_GAIN: f64 = 12.0;

pub struct EqPreset {
    pub id: &'static str,
    pub label: &'static str,
    pub bands: [f64; BAND_COUNT],
    pub bass: f64,
}

pub const EQ_PRESETS: &[EqPreset] = &[
    EqPreset { id: "flat", label: "Flat", bands: [0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0], bass: 0.0 },
    EqPreset { id: "bass-boost", label: "Bass boost", bands: [6.0, 5.0, 4.0, 2.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0], bass: 6.0 },
    EqPreset { id: "electronic", label: "Electronic / Dubstep", bands: [6.0, 5.0, 2.0, 0.0, -2.0, 1.0, 1.0, 3.0, 4.0, 5.0], bass: 4.0 },
    EqPreset { id: "hip-hop", label: "Hip-Hop", bands: [5.0, 5.0, 3.0, 1.0, -1.0, -1.0, 1.0, 1.0, 2.0, 2.0], bass: 4.0 },
    EqPreset { id: "vocal", label: "Vocal", bands: [-2.0, -2.0, -1.0, 1.0, 3.0, 4.0, 3.0, 1.0, 0.0, -1.0], bass: 0.0 },
    EqPreset { id: "late-night", label: "Late night", bands: [-2.0, -1.0, 0.0, 1.0, 1.0, 0.0, -1.0, -2.0, -3.0, -4.0], bass: 0.0 },
    EqPreset { id: "treble-boost", label: "Treble boost", bands: [0.0, 0.0, 0.0, 0.0, 0.0, 1.0, 3.0, 5.0, 6.0, 7.0], bass: 0.0 },
    EqPreset { id: "rock", label: "Rock", bands: [5.0, 4.0, 2.0, -1.0, -2.0, -1.0, 2.0, 4.0, 5.0, 5.0], bass: 2.0 },
    EqPreset { id: "loudness", label: "Loudness", bands: [6.0, 4.0, 0.0, 0.0, -1.0, 0.0, -1.0, 0.0, 3.0, 5.0], bass: 3.0 },
];

pub const BAND_KEYS: [&str; BAND_COUNT] = ["band0", "band1", "band2", "band3", "band4", "band5", "band6", "band7", "band8", "band9"];

pub fn band_key(i: usize) -> String {
    BAND_KEYS[i].to_string()
}

/// Preset by id. "bass" was the id of the bass preset in earlier Rust builds.
pub fn preset(id: &str) -> Option<&'static EqPreset> {
    let id = if id == "bass" { "bass-boost" } else { id };
    EQ_PRESETS.iter().find(|p| p.id == id)
}

fn num(map: &HashMap<String, SettingValue>, key: &str, default: f64) -> f64 {
    match map.get(key) {
        Some(SettingValue::Number(n)) if n.is_finite() => *n,
        _ => default,
    }
}

fn str_of<'a>(map: &'a HashMap<String, SettingValue>, key: &str) -> Option<&'a str> {
    match map.get(key) {
        Some(SettingValue::String(s)) => Some(s.as_str()),
        _ => None,
    }
}

/// Effective equalizer values of a settings map. Band gains missing from the settings (settings saved by an older
/// build, which only stored the preset) come from the preset.
pub struct EqValues {
    pub preset: String,
    pub gains: [f64; BAND_COUNT],
    pub bass_boost: f64,
    pub boost: f64,
}

pub fn values(map: &HashMap<String, SettingValue>) -> EqValues {
    let preset_id = str_of(map, "preset").unwrap_or("flat");
    let from_preset = preset(preset_id);
    let mut gains = [0.0; BAND_COUNT];
    for (i, g) in gains.iter_mut().enumerate() {
        let fallback = from_preset.map_or(0.0, |p| p.bands[i]);
        *g = num(map, &band_key(i), fallback).clamp(-MAX_GAIN, MAX_GAIN);
    }
    EqValues {
        preset: from_preset.map_or_else(|| preset_id.to_string(), |p| p.id.to_string()),
        gains,
        bass_boost: num(map, "bassBoost", from_preset.map_or(0.0, |p| p.bass)).clamp(0.0, MAX_GAIN),
        boost: num(map, "boost", 100.0).clamp(100.0, 300.0),
    }
}

/// Electron's equalizer onChange rules applied to a settings patch, given the current settings:
/// choosing a preset writes its bands and bass boost; changing a band or the bass boost away from the
/// selected preset switches the preset to "custom".
pub fn adjust_patch(current: &HashMap<String, SettingValue>, patch: &mut HashMap<String, SettingValue>) {
    if let Some(p) = str_of(patch, "preset").and_then(preset) {
        patch.insert("preset".into(), SettingValue::String(p.id.into()));
        patch.insert("bassBoost".into(), SettingValue::Number(p.bass));
        for (i, g) in p.bands.iter().enumerate() {
            patch.insert(band_key(i), SettingValue::Number(*g));
        }
        return;
    }
    let mut merged = current.clone();
    merged.extend(patch.iter().map(|(k, v)| (k.clone(), v.clone())));
    let v = values(&merged);
    if let Some(p) = preset(&v.preset) {
        if v.gains != p.bands || v.bass_boost != p.bass {
            patch.insert("preset".into(), SettingValue::String("custom".into()));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preset_writes_bands_and_band_edit_makes_custom() {
        let current = HashMap::new();
        let mut patch = HashMap::from([("preset".to_string(), SettingValue::String("rock".into()))]);
        adjust_patch(&current, &mut patch);
        assert!(matches!(patch.get("band0"), Some(SettingValue::Number(n)) if *n == 5.0));
        assert!(matches!(patch.get("bassBoost"), Some(SettingValue::Number(n)) if *n == 2.0));

        let mut edit = HashMap::from([("band3".to_string(), SettingValue::Number(4.0))]);
        adjust_patch(&patch, &mut edit);
        assert!(matches!(edit.get("preset"), Some(SettingValue::String(s)) if s == "custom"));

        let mut boost = HashMap::from([("boost".to_string(), SettingValue::Number(150.0))]);
        adjust_patch(&patch, &mut boost);
        assert!(!boost.contains_key("preset"), "the volume booster is not part of a preset");
    }

    #[test]
    fn legacy_preset_only_settings_use_the_preset_bands() {
        let map = HashMap::from([("preset".to_string(), SettingValue::String("bass".into()))]);
        let v = values(&map);
        assert_eq!(v.preset, "bass-boost");
        assert_eq!(v.gains[0], 6.0);
        assert_eq!(v.bass_boost, 6.0);
        assert_eq!(v.boost, 100.0);
    }
}
