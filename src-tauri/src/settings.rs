use crate::state::{GeneralSettings, SettingValue};
use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use parking_lot::{Condvar, Mutex, RwLock};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::Duration;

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

/// Debounce for settings writes: a burst of slider changes costs one disk write.
const WRITE_DEBOUNCE: Duration = Duration::from_millis(400);

struct Inner {
    file_path: PathBuf,
    secret_keys: HashMap<String, HashSet<String>>,
    data: RwLock<AppSettings>,
    /// Set by every change, cleared by the writer thread when it snapshots the data.
    dirty: Mutex<bool>,
    wake: Condvar,
    /// Serializes the actual file writes (writer thread vs. the final flush at exit).
    io: Mutex<()>,
}

pub struct SettingsStore {
    inner: Arc<Inner>,
    writer: OnceLock<()>,
}

/// Plugin id -> keys whose values are secrets (stored DPAPI-encrypted, never exported).
pub type SecretKeys = HashMap<String, HashSet<String>>;

impl SettingsStore {
    pub fn new(file_path: PathBuf, secret_keys: SecretKeys) -> Self {
        let mut loaded = load_settings_file(&file_path);
        decrypt_secrets(&mut loaded, &secret_keys);
        Self {
            inner: Arc::new(Inner {
                file_path,
                secret_keys,
                data: RwLock::new(loaded),
                dirty: Mutex::new(false),
                wake: Condvar::new(),
                io: Mutex::new(()),
            }),
            writer: OnceLock::new(),
        }
    }

    pub fn get_general(&self) -> GeneralSettings {
        self.inner.data.read().general.clone()
    }

    pub fn set_general(&self, patch: serde_json::Value) -> GeneralSettings {
        {
            let mut d = self.inner.data.write();
            apply_general_patch(&mut d.general, &patch);
        }
        self.schedule_write();
        self.get_general()
    }

    pub fn get_plugin(&self, id: &str) -> PluginSettingsRecord {
        self.inner
            .data
            .read()
            .plugins
            .get(id)
            .cloned()
            .unwrap_or_default()
    }

    pub fn set_plugin(&self, id: &str, enabled: Option<bool>, settings_patch: Option<HashMap<String, SettingValue>>) {
        {
            let mut d = self.inner.data.write();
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
        self.schedule_write();
    }

    pub fn is_secret_key(&self, plugin_id: &str, key: &str) -> bool {
        self.inner
            .secret_keys
            .get(plugin_id)
            .map(|s| s.contains(key))
            .unwrap_or(false)
    }

    /// Portable backup in the Electron build's format (src/main/backup.ts): secrets and machine-specific
    /// values are left out, so the file is safe to share and the two builds can read each other's backups.
    pub fn export_json(&self, plugins: &[(String, bool, HashMap<String, SettingValue>)]) -> Result<String, String> {
        let general = self.get_general();
        let mut out_plugins = serde_json::Map::new();
        for (id, enabled, settings) in plugins {
            let mut clean = serde_json::Map::new();
            let mut keys: Vec<&String> = settings.keys().collect();
            keys.sort();
            for k in keys {
                if never_export(id, k) || self.is_secret_key(id, k) {
                    continue;
                }
                if let Ok(v) = serde_json::to_value(&settings[k]) {
                    clean.insert(k.clone(), v);
                }
            }
            out_plugins.insert(id.clone(), json!({ "enabled": enabled, "settings": clean }));
        }
        let file = json!({
            "app": BACKUP_APP,
            "version": BACKUP_VERSION,
            "exportedAt": iso8601_now(),
            "general": { "mediaKeys": general.media_keys, "checkForUpdates": general.check_for_updates },
            "plugins": out_plugins,
        });
        serde_json::to_string_pretty(&file).map_err(|e| e.to_string())
    }

    /// Imports a backup (the portable format above, or an older raw settings dump of this build). Only known
    /// plugins and keys with the right value types are taken (`sanitize` decides); DPAPI-protected secret values
    /// from an older dump are decrypted, so they are stored (re-encrypted) like any other secret.
    pub fn import_json(
        &self,
        raw: &str,
        sanitize: impl Fn(&str, HashMap<String, SettingValue>) -> Option<HashMap<String, SettingValue>>,
    ) -> Result<usize, String> {
        if raw.trim().is_empty() {
            return Err("The file is empty.".into());
        }
        if raw.len() > MAX_BACKUP_BYTES {
            return Err("The file is too large to be a settings backup.".into());
        }
        let parsed: serde_json::Value = serde_json::from_str(raw).map_err(|_| "The file is not valid JSON.".to_string())?;
        let Some(obj) = parsed.as_object() else {
            return Err("This is not a YTM Desktop settings file.".into());
        };
        match obj.get("app") {
            Some(serde_json::Value::String(app)) if app == BACKUP_APP => {
                let version = obj.get("version").and_then(|v| v.as_f64()).unwrap_or(0.0);
                if version < 1.0 {
                    return Err("Unrecognised backup version.".into());
                }
                if version > BACKUP_VERSION as f64 {
                    return Err("This backup was made by a newer version of YTM Desktop. Please update the app.".into());
                }
            }
            Some(_) => return Err("This is not a YTM Desktop settings file.".into()),
            // An older export of this build was the raw settings file (version/general/plugins).
            None if obj.contains_key("plugins") => {}
            None => return Err("This is not a YTM Desktop settings file.".into()),
        }

        let mut imported = 0usize;
        {
            let mut d = self.inner.data.write();
            if let Some(general) = obj.get("general") {
                let mut patch = general.clone();
                if let Some(m) = patch.as_object_mut() {
                    m.remove("launchAtLogin"); // a per-machine choice
                }
                apply_general_patch(&mut d.general, &patch);
            }
            if let Some(plugins) = obj.get("plugins").and_then(|v| v.as_object()) {
                for (id, entry) in plugins {
                    let Some(entry) = entry.as_object() else { continue };
                    let mut values = HashMap::new();
                    if let Some(settings) = entry.get("settings").and_then(|v| v.as_object()) {
                        for (k, v) in settings {
                            if never_import(id, k) {
                                continue;
                            }
                            let Ok(mut value) = serde_json::from_value::<SettingValue>(v.clone()) else { continue };
                            if let SettingValue::String(s) = &mut value {
                                if s.starts_with(ENCRYPTED_PREFIX) {
                                    let is_secret = self.inner.secret_keys.get(id.as_str()).is_some_and(|keys| keys.contains(k));
                                    match dpapi::decrypt(s) {
                                        Some(plain) if is_secret => *s = plain,
                                        _ => continue, // undecryptable (another PC / user) or not a secret field
                                    }
                                }
                            }
                            values.insert(k.clone(), value);
                        }
                    }
                    let Some(values) = sanitize(id, values) else { continue };
                    let rec = d.plugins.entry(id.clone()).or_default();
                    if let Some(en) = entry.get("enabled").and_then(|v| v.as_bool()) {
                        rec.enabled = Some(en);
                    }
                    imported += values.len();
                    rec.settings.get_or_insert_with(HashMap::new).extend(values);
                }
            }
        }
        self.schedule_write();
        Ok(imported)
    }

    /// Marks the settings dirty; a background thread writes them ~400 ms later (coalescing bursts).
    fn schedule_write(&self) {
        *self.inner.dirty.lock() = true;
        self.inner.wake.notify_one();
        self.writer.get_or_init(|| {
            let inner = self.inner.clone();
            let spawned = std::thread::Builder::new()
                .name("settings-writer".into())
                .stack_size(256 * 1024)
                .spawn(move || loop {
                    {
                        let mut dirty = inner.dirty.lock();
                        while !*dirty {
                            inner.wake.wait(&mut dirty);
                        }
                    }
                    std::thread::sleep(WRITE_DEBOUNCE);
                    inner.write_if_dirty();
                });
            if spawned.is_err() {
                // No thread: fall back to writing right away.
                self.inner.write_if_dirty();
            }
        });
    }

    /// Writes pending changes now (app exit).
    pub fn flush_now(&self) {
        self.inner.write_if_dirty();
    }
}

impl Inner {
    fn write_if_dirty(&self) {
        let _io = self.io.lock();
        {
            let mut dirty = self.dirty.lock();
            if !*dirty {
                return;
            }
            *dirty = false;
        }
        let mut out = self.data.read().clone();
        encrypt_secrets(&mut out, &self.secret_keys);
        if let Some(parent) = self.file_path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        if let Ok(json) = serde_json::to_string_pretty(&out) {
            let _ = write_atomic(&self.file_path, json.as_bytes());
        }
    }
}

fn apply_general_patch(general: &mut GeneralSettings, patch: &serde_json::Value) {
    if let Some(mk) = patch.get("mediaKeys").and_then(|v| v.as_str()) {
        if mk == "native" || mk == "global" {
            general.media_keys = mk.to_string();
        }
    }
    if let Some(la) = patch.get("launchAtLogin").and_then(|v| v.as_bool()) {
        general.launch_at_login = la;
    }
    if let Some(cu) = patch.get("checkForUpdates").and_then(|v| v.as_bool()) {
        general.check_for_updates = cu;
    }
}

fn for_each_secret(settings: &mut AppSettings, secret_keys: &SecretKeys, mut f: impl FnMut(&mut String)) {
    for (id, keys) in secret_keys {
        let Some(map) = settings.plugins.get_mut(id).and_then(|rec| rec.settings.as_mut()) else { continue };
        for key in keys {
            if let Some(SettingValue::String(val)) = map.get_mut(key) {
                f(val);
            }
        }
    }
}

fn decrypt_secrets(settings: &mut AppSettings, secret_keys: &SecretKeys) {
    for_each_secret(settings, secret_keys, |val| {
        if val.starts_with(ENCRYPTED_PREFIX) {
            *val = dpapi::decrypt(val).unwrap_or_default();
        }
    });
}

fn encrypt_secrets(settings: &mut AppSettings, secret_keys: &SecretKeys) {
    for_each_secret(settings, secret_keys, |val| {
        if !val.is_empty() && !val.starts_with(ENCRYPTED_PREFIX) {
            if let Some(enc) = dpapi::encrypt(val) {
                *val = enc;
            }
        }
    });
}

/// Reads settings.json. A file that exists but does not parse is kept as settings.json.bad (so a hand edit or a
/// half-written file is never silently thrown away) before the defaults are used.
fn load_settings_file(path: &Path) -> AppSettings {
    let Ok(raw) = fs::read_to_string(path) else {
        return AppSettings::default();
    };
    match serde_json::from_str(&raw) {
        Ok(settings) => settings,
        Err(_) => {
            let bad = path.with_extension("json.bad");
            if fs::rename(path, &bad).is_err() {
                let _ = fs::write(&bad, raw.as_bytes());
            }
            AppSettings::default()
        }
    }
}

/// Writes through a temp file unique to this process and write, then renames it over the target.
fn write_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let n = SEQ.fetch_add(1, Ordering::Relaxed);
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("settings.json");
    let tmp = path.with_file_name(format!("{name}.{}.{n}.tmp", std::process::id()));
    if let Err(e) = fs::write(&tmp, bytes) {
        let _ = fs::remove_file(&tmp);
        return Err(e);
    }
    fs::rename(&tmp, path).inspect_err(|_| {
        let _ = fs::remove_file(&tmp);
    })
}

const BACKUP_APP: &str = "ytm-desktop";
const BACKUP_VERSION: u32 = 1;
const MAX_BACKUP_BYTES: usize = 1_000_000;

/// Keys that never leave the machine and are never imported (as in src/main/backup.ts NEVER_EXPORT).
/// Machine-specific values and the API token: never exported, never imported.
fn never_import(plugin: &str, key: &str) -> bool {
    matches!(
        (plugin, key),
        ("stream-deck-api", "token") | ("appearance", "imageFile") | ("sound", "outputDevice" | "outputLabel")
    )
}

/// Left out of an export, as in Electron's NEVER_EXPORT: the above plus the scrobbler credentials. (An older raw
/// backup of this build that still holds them, DPAPI-protected, imports them on the same PC.)
fn never_export(plugin: &str, key: &str) -> bool {
    never_import(plugin, key) || matches!((plugin, key), ("scrobbler", "apiKey" | "apiSecret" | "sessionKey" | "listenbrainzToken"))
}

/// UTC "YYYY-MM-DDTHH:MM:SS.mmmZ" without a date crate.
fn iso8601_now() -> String {
    let ms = crate::state::now_ms();
    let secs = ms / 1000;
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    // Civil-from-days (Howard Hinnant).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!(
        "{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}.{:03}Z",
        rem / 3600,
        (rem % 3600) / 60,
        rem % 60,
        ms % 1000
    )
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
        let _ = write_atomic(path, json.as_bytes());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("ytmd-settings-{tag}-{}-{}", std::process::id(), crate::state::now_ms()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn secrets() -> SecretKeys {
        HashMap::from([("scrobbler".to_string(), HashSet::from(["sessionKey".to_string()]))])
    }

    #[test]
    fn unparsable_settings_are_kept_as_bad_file() {
        let dir = temp_dir("bad");
        let path = dir.join("settings.json");
        fs::write(&path, "{ not json").unwrap();
        let store = SettingsStore::new(path.clone(), secrets());
        assert_eq!(store.get_general().media_keys, "native");
        assert_eq!(fs::read_to_string(dir.join("settings.json.bad")).unwrap(), "{ not json");
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn writes_are_debounced_and_flush_now_writes() {
        let dir = temp_dir("write");
        let path = dir.join("settings.json");
        let store = SettingsStore::new(path.clone(), secrets());
        store.set_plugin("tray", Some(false), None);
        assert!(!path.exists(), "the write is deferred");
        store.flush_now();
        let saved: AppSettings = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(saved.plugins["tray"].enabled, Some(false));
        let leftovers = fs::read_dir(&dir).unwrap().filter(|e| e.as_ref().unwrap().path().extension().is_some_and(|x| x == "tmp")).count();
        assert_eq!(leftovers, 0);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn export_leaves_out_secrets_and_import_takes_known_values() {
        let dir = temp_dir("backup");
        let store = SettingsStore::new(dir.join("settings.json"), secrets());
        let plugins = vec![
            (
                "scrobbler".to_string(),
                true,
                HashMap::from([
                    ("sessionKey".to_string(), SettingValue::String("s3cret".into())),
                    ("service".to_string(), SettingValue::String("lastfm".into())),
                    ("apiKey".to_string(), SettingValue::String("k3y".into())),
                ]),
            ),
            ("stream-deck-api".to_string(), true, HashMap::from([("token".to_string(), SettingValue::String("tok".into()))])),
        ];
        let out = store.export_json(&plugins).unwrap();
        assert!(!out.contains("s3cret") && !out.contains("\"tok\"") && !out.contains("k3y"));
        assert!(out.contains("\"app\": \"ytm-desktop\""));

        let raw = r#"{"version":2,"general":{"mediaKeys":"global","launchAtLogin":true},"plugins":{
            "scrobbler":{"enabled":true,"settings":{"sessionKey":"plain-secret","service":"listenbrainz"}},
            "stream-deck-api":{"settings":{"token":"stolen"}},
            "nope":{"settings":{"x":1}}}}"#;
        let n = store
            .import_json(raw, |id, values| (id != "nope").then_some(values))
            .unwrap();
        assert_eq!(n, 2);
        assert_eq!(store.get_general().media_keys, "global");
        assert!(!store.get_general().launch_at_login);
        let scrob = store.get_plugin("scrobbler").settings.unwrap();
        assert!(matches!(scrob.get("sessionKey"), Some(SettingValue::String(s)) if s == "plain-secret"));
        assert!(store.get_plugin("stream-deck-api").settings.unwrap_or_default().is_empty());
        assert!(store.get_plugin("nope").settings.is_none());
        assert!(store.import_json(r#"{"app":"ytm-desktop","version":9,"plugins":{}}"#, |_, v| Some(v)).is_err());
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn iso_timestamp_shape() {
        let s = iso8601_now();
        assert_eq!(s.len(), 24);
        assert!(s.ends_with('Z') && s.as_bytes()[10] == b'T');
    }
}
