use crate::state::{GeneralSettings, SettingValue};
use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

const ENCRYPTED_PREFIX: &str = "dpapi:v1:";
pub const SETTINGS_VERSION: u32 = 2;

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct PluginSettingsRecord {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub settings: Option<HashMap<String, SettingValue>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppSettings {
    pub version: u32,
    pub general: GeneralSettings,
    pub plugins: HashMap<String, PluginSettingsRecord>,
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            version: SETTINGS_VERSION,
            general: GeneralSettings::default(),
            plugins: HashMap::new(),
        }
    }
}

#[cfg(windows)]
mod dpapi {
    use super::*;
    use std::ptr::null_mut;
    use windows::Win32::Foundation::{LocalFree, HLOCAL};
    use windows::Win32::Security::Cryptography::{
        CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };

    pub fn encrypt(plain: &str) -> Option<String> {
        let mut bytes = plain.as_bytes().to_vec();
        let input = CRYPT_INTEGER_BLOB {
            cbData: bytes.len() as u32,
            pbData: bytes.as_mut_ptr(),
        };
        let mut output = CRYPT_INTEGER_BLOB::default();
        let ok = unsafe {
            CryptProtectData(
                &input,
                None,
                None,
                None,
                None,
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        };
        if ok.is_err() {
            return None;
        }
        let slice = unsafe { std::slice::from_raw_parts(output.pbData, output.cbData as usize) };
        let encoded = format!("{}{}", ENCRYPTED_PREFIX, B64.encode(slice));
        unsafe {
            let _ = LocalFree(HLOCAL(output.pbData as *mut _));
        }
        Some(encoded)
    }

    pub fn decrypt(cipher: &str) -> Option<String> {
        let b64 = cipher.strip_prefix(ENCRYPTED_PREFIX)?;
        let mut raw = B64.decode(b64).ok()?;
        let input = CRYPT_INTEGER_BLOB {
            cbData: raw.len() as u32,
            pbData: raw.as_mut_ptr(),
        };
        let mut output = CRYPT_INTEGER_BLOB::default();
        let ok = unsafe {
            CryptUnprotectData(
                &input,
                Some(null_mut()),
                None,
                None,
                None,
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        };
        if ok.is_err() {
            return None;
        }
        let slice = unsafe { std::slice::from_raw_parts(output.pbData, output.cbData as usize) };
        let result = String::from_utf8(slice.to_vec()).ok();
        unsafe {
            let _ = LocalFree(HLOCAL(output.pbData as *mut _));
        }
        result
    }
}

#[cfg(not(windows))]
mod dpapi {
    pub fn encrypt(plain: &str) -> Option<String> {
        Some(plain.to_string())
    }
    pub fn decrypt(cipher: &str) -> Option<String> {
        Some(cipher.to_string())
    }
}

pub struct SettingsStore {
    file_path: PathBuf,
    secret_keys: HashMap<String, HashSet<String>>,
    data: RwLock<AppSettings>,
}

impl SettingsStore {
    pub fn new(file_path: PathBuf, secret_keys: HashMap<String, HashSet<String>>) -> Self {
        let mut loaded: AppSettings = fs::read_to_string(&file_path)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default();

        // Decrypt secrets in memory
        for (id, keys) in &secret_keys {
            if let Some(rec) = loaded.plugins.get_mut(id) {
                if let Some(map) = rec.settings.as_mut() {
                    for key in keys {
                        if let Some(SettingValue::String(val)) = map.get_mut(key) {
                            if val.starts_with(ENCRYPTED_PREFIX) {
                                if let Some(plain) = dpapi::decrypt(val) {
                                    *val = plain;
                                } else {
                                    *val = String::new();
                                }
                            }
                        }
                    }
                }
            }
        }

        Self {
            file_path,
            secret_keys,
            data: RwLock::new(loaded),
        }
    }

    pub fn get_general(&self) -> GeneralSettings {
        self.data.read().general.clone()
    }

    pub fn set_general(&self, patch: serde_json::Value) -> GeneralSettings {
        {
            let mut d = self.data.write();
            if let Some(mk) = patch.get("mediaKeys").and_then(|v| v.as_str()) {
                d.general.media_keys = mk.to_string();
            }
            if let Some(la) = patch.get("launchAtLogin").and_then(|v| v.as_bool()) {
                d.general.launch_at_login = la;
            }
            if let Some(cu) = patch.get("checkForUpdates").and_then(|v| v.as_bool()) {
                d.general.check_for_updates = cu;
            }
        }
        self.flush_sync();
        self.get_general()
    }

    pub fn get_plugin(&self, id: &str) -> PluginSettingsRecord {
        self.data
            .read()
            .plugins
            .get(id)
            .cloned()
            .unwrap_or_default()
    }

    pub fn set_plugin(&self, id: &str, enabled: Option<bool>, settings_patch: Option<HashMap<String, SettingValue>>) {
        {
            let mut d = self.data.write();
            let entry = d.plugins.entry(id.to_string()).or_default();
            if let Some(en) = enabled {
                entry.enabled = Some(en);
            }
            if let Some(patch) = settings_patch {
                let map = entry.settings.get_or_insert_with(HashMap::new);
                for (k, v) in patch {
                    map.insert(k, v);
                }
            }
        }
        self.flush_sync();
    }

    pub fn is_secret_key(&self, plugin_id: &str, key: &str) -> bool {
        self.secret_keys
            .get(plugin_id)
            .map(|s| s.contains(key))
            .unwrap_or(false)
    }

    pub fn export_json(&self) -> Result<String, String> {
        let d = self.data.read().clone();
        serde_json::to_string_pretty(&d).map_err(|e| e.to_string())
    }

    pub fn import_json(&self, raw: &str) -> Result<(), String> {
        let parsed: AppSettings = serde_json::from_str(raw).map_err(|e| format!("Invalid settings JSON: {e}"))?;
        *self.data.write() = parsed;
        self.flush_sync();
        Ok(())
    }

    pub fn flush_sync(&self) {
        let mut out = self.data.read().clone();
        for (id, keys) in &self.secret_keys {
            if let Some(rec) = out.plugins.get_mut(id) {
                if let Some(map) = rec.settings.as_mut() {
                    for key in keys {
                        if let Some(SettingValue::String(val)) = map.get_mut(key) {
                            if !val.is_empty() && !val.starts_with(ENCRYPTED_PREFIX) {
                                if let Some(enc) = dpapi::encrypt(val) {
                                    *val = enc;
                                }
                            }
                        }
                    }
                }
            }
        }
        if let Some(parent) = self.file_path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let tmp = self.file_path.with_extension("json.tmp");
        if let Ok(json) = serde_json::to_string_pretty(&out) {
            if fs::write(&tmp, json).is_ok() {
                let _ = fs::rename(&tmp, &self.file_path);
            }
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowState {
    pub width: u32,
    pub height: u32,
    pub x: Option<i32>,
    pub y: Option<i32>,
    pub maximized: bool,
}

impl Default for WindowState {
    fn default() -> Self {
        Self {
            width: 1280,
            height: 820,
            x: None,
            y: None,
            maximized: false,
        }
    }
}

pub fn load_window_state(path: &Path) -> WindowState {
    fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

pub fn save_window_state(path: &Path, state: &WindowState) {
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if let Ok(json) = serde_json::to_string_pretty(state) {
        let _ = fs::write(path, json);
    }
}
