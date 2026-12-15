use crate::plugins;
use crate::plugins::appearance::{apply_ytm_styles, get_appearance_vars};
use crate::plugins::hotkeys::{self, HotkeyState};
use crate::plugins::player_bar;
use crate::plugins::equalizer;
use crate::plugins::sleep_timer::{self, SleepMode, SleepTimerManager};
use crate::plugins::stream_deck_api::{self, exec_ytm_command, StreamDeckServerState};
use crate::plugins::updater::check_for_updates;
use crate::settings::SettingsStore;
use crate::state::{
    AppSharedState, CommandInfo, CookieImportResult, GeneralSettings, LyricsPayload, NavState,
    PairPrompt, PlayerState, PluginInfo, SettingValue, UpdateStatus,
};
use crate::windows::{app_url, layout_children};
use serde_json::json;
use std::collections::HashMap;
use std::sync::Arc;
use tauri::{AppHandle, Emitter, LogicalSize, Manager, State, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_dialog::DialogExt;

pub struct BackendCtx {
    pub shared: Arc<AppSharedState>,
    pub settings: Arc<SettingsStore>,
    pub sd_state: Arc<StreamDeckServerState>,
    pub sleep_timer: Arc<SleepTimerManager>,
    pub hotkeys: Arc<HotkeyState>,
}

#[tauri::command]
pub fn win_minimize(app: AppHandle) {
    if let Some(w) = app.get_window("main") {
        let _ = w.minimize();
    }
}

#[tauri::command]
pub fn win_toggle_maximize(app: AppHandle) {
    if let Some(w) = app.get_window("main") {
        if w.is_maximized().unwrap_or(false) {
            let _ = w.unmaximize();
        } else {
            let _ = w.maximize();
        }
    }
}

#[tauri::command]
pub fn win_close(app: AppHandle) {
    if let Some(w) = app.get_window("main") {
        let _ = w.close();
    }
}

/// Starts moving the window that holds the calling webview, from a mousedown on a `.drag` area. WebView2 moves the
/// window for `-webkit-app-region: drag` by itself; WebKitGTK (Linux) ignores that CSS, so tauri-bridge.ts calls this
/// there instead.
#[tauri::command]
pub fn win_start_drag(webview: tauri::Webview) {
    let _ = webview.window().start_dragging();
}

#[tauri::command]
pub fn win_is_maximized(app: AppHandle) -> bool {
    app.get_window("main")
        .and_then(|w| w.is_maximized().ok())
        .unwrap_or(false)
}

#[tauri::command(async)]
pub fn win_open_settings(app: AppHandle, ctx: State<BackendCtx>, tab: Option<String>) {
    *ctx.shared.settings_visible.write() = true;
    if let Some(ref t) = tab {
        *ctx.shared.pending_settings_tab.write() = Some(t.clone());
        let _ = app.emit("settings:show-tab", t);
    }
    if let Some(w) = app.get_window("main") {
        layout_children(&w, &ctx.shared);
    }
}

#[tauri::command]
pub fn win_close_settings(app: AppHandle, ctx: State<BackendCtx>) {
    *ctx.shared.settings_visible.write() = false;
    if let Some(w) = app.get_window("main") {
        layout_children(&w, &ctx.shared);
    }
}

#[tauri::command]
pub fn settings_take_tab(ctx: State<BackendCtx>) -> Option<String> {
    ctx.shared.pending_settings_tab.write().take()
}

#[tauri::command(async)]
pub fn win_toggle_mini(app: AppHandle, ctx: State<BackendCtx>) {
    if app.get_webview_window("mini").is_some() {
        win_hide_mini(app);
    } else {
        let (width, height) = ctx.shared.mini_size();
        if let Ok(mini) = WebviewWindowBuilder::new(&app, "mini", app_url("mini"))
            .title("YTM Mini Player")
            .inner_size(width, height)
            .visible(false)
            .decorations(false)
            .resizable(false)
            .always_on_top(mini_pinned(&ctx.settings))
            .build()
        {
            if let Some(pos) = *ctx.shared.mini_position.read() {
                let _ = mini.set_position(pos);
            }
            let shared = ctx.shared.clone();
            let handle = app.clone();
            mini.on_window_event(move |event| {
                if matches!(event, tauri::WindowEvent::Resized(_) | tauri::WindowEvent::Destroyed) {
                    let visible = !matches!(event, tauri::WindowEvent::Destroyed)
                        && handle.get_webview_window("mini").is_some_and(|w| !w.is_minimized().unwrap_or(false));
                    if std::mem::replace(&mut *shared.mini_visible.write(), visible) != visible {
                        shared.lyrics_changed.notify_one();
                    }
                }
                if matches!(event, tauri::WindowEvent::Destroyed) {
                    crate::windows::set_viz_demand(&handle, &shared, "mini", false);
                }
                if let tauri::WindowEvent::Moved(pos) = event {
                    if pos.x != -32000 && pos.y != -32000 {
                        *shared.mini_position.write() = Some(*pos);
                    }
                }
            });
            if mini.show().is_err() {
                let _ = mini.destroy();
                return;
            }
            if !std::mem::replace(&mut *ctx.shared.mini_visible.write(), true) {
                ctx.shared.lyrics_changed.notify_one();
            }
            let _ = mini.set_focus();
        }
    }
}

fn mini_pinned(settings: &SettingsStore) -> bool {
    !matches!(settings.get_plugin("mini-player").settings.as_ref()
        .and_then(|m| m.get("alwaysOnTop")), Some(SettingValue::Bool(false)))
}

#[tauri::command]
pub fn win_hide_mini(app: AppHandle) {
    if let Some(mini) = app.get_webview_window("mini") {
        let _ = mini.destroy();
    }
}

#[tauri::command]
pub fn win_pin_mini(app: AppHandle, ctx: State<BackendCtx>, pinned: bool) {
    let patch = HashMap::from([("alwaysOnTop".into(), SettingValue::Bool(pinned))]);
    plugins_set_settings(app, ctx, "mini-player".into(), patch);
}

#[tauri::command]
pub fn win_mini_mode(app: AppHandle, ctx: State<BackendCtx>, mode: String) {
    *ctx.shared.mini_card.write() = mode == "card";
    if let Some(mini) = app.get_webview_window("mini") {
        let (width, height) = ctx.shared.mini_size();
        let _ = mini.set_size(LogicalSize::new(width, height));
    }
}

#[tauri::command]
pub fn viz_demand(view: tauri::Webview, ctx: State<BackendCtx>, active: bool) {
    crate::windows::set_viz_demand(view.app_handle(), &ctx.shared, view.label(), active);
}

#[tauri::command]
pub fn player_get_state(ctx: State<BackendCtx>) -> PlayerState {
    ctx.shared.player.read().clone()
}

#[tauri::command]
pub fn player_command(app: AppHandle, ctx: State<BackendCtx>, name: String, arg: Option<f64>) {
    let cur_vol = ctx.shared.player.read().volume as f64;
    let cmd = match name.as_str() {
        "play" => json!({ "type": "play" }),
        "pause" => json!({ "type": "pause" }),
        "toggle-play" => json!({ "type": "toggle" }),
        "next" => json!({ "type": "next" }),
        "previous" => json!({ "type": "previous" }),
        "volume" => json!({ "type": "setVolume", "volume": arg.unwrap_or(50.0) }),
        "volume-up" => json!({ "type": "setVolume", "volume": (cur_vol + arg.unwrap_or(5.0)).min(100.0) }),
        "volume-down" => json!({ "type": "setVolume", "volume": (cur_vol - arg.unwrap_or(5.0)).max(0.0) }),
        "mute" => json!({ "type": "mute" }),
        "unmute" => json!({ "type": "unmute" }),
        "toggle-mute" => {
            if ctx.shared.player.read().is_muted {
                json!({ "type": "unmute" })
            } else {
                json!({ "type": "mute" })
            }
        }
        "like" => json!({ "type": "like" }),
        "dislike" => json!({ "type": "dislike" }),
        "seek" => json!({ "type": "seek", "time": arg.unwrap_or(0.0) }),
        "shuffle" => json!({ "type": "shuffle" }),
        "repeat" => json!({ "type": "repeat" }),
        _ => return,
    };
    exec_ytm_command(&app, cmd);
}

#[tauri::command]
pub fn plugins_list(ctx: State<BackendCtx>) -> Vec<PluginInfo> {
    plugins_list_internal(&ctx)
}

/// Pushes the current plugin list (settings and live status) to every window.
pub fn emit_plugins_changed(app: &AppHandle) {
    if let Some(ctx) = app.try_state::<BackendCtx>() {
        let list = plugins_list_internal(&ctx);
        let _ = app.emit("plugins:changed", &list);
    }
}

const STYLE_PLUGINS: &[&str] = &["appearance", "enhancements", "playback-polish", "equalizer", "sound", "visualizer"];

/// Side effects of a plugin's enabled flag or settings changing (re-register hotkeys, refresh player-bar buttons,
/// restyle the page, reconnect Discord, restart the Stream Deck server).
fn after_plugin_change(app: &AppHandle, ctx: &BackendCtx, id: &str) {
    if id == "lyrics" {
        ctx.shared.lyrics_changed.notify_one();
    }
    if id == "mini-player" {
        if let Some(mini) = app.get_webview_window("mini") {
            let _ = mini.set_always_on_top(mini_pinned(&ctx.settings));
        }
    }
    if id == hotkeys::PLUGIN_ID {
        hotkeys::apply(app);
    }
    if id == plugins::discord::PLUGIN_ID {
        ctx.shared.discord_changed.notify_one();
    }
    if id == stream_deck_api::PLUGIN_ID {
        ctx.sd_state.restart();
    }
    if id == sleep_timer::PLUGIN_ID && !plugin_enabled(&ctx.settings, id) {
        ctx.sleep_timer.cancel();
    }
    player_bar::apply(app, &ctx.settings);
    if STYLE_PLUGINS.contains(&id) {
        apply_ytm_styles(app, &ctx.settings);
        let vars = get_appearance_vars(&ctx.settings);
        let _ = app.emit("appearance:vars", vars);
    }
}

fn plugin_enabled(settings: &SettingsStore, id: &str) -> bool {
    let default = plugins::builtin_metas().into_iter().find(|m| m.id == id).is_some_and(|m| m.default_enabled);
    settings.get_plugin(id).enabled.unwrap_or(default)
}

fn effective_plugin_settings(settings: &SettingsStore, id: &str) -> HashMap<String, SettingValue> {
    plugins::effective_settings(settings)
        .into_iter()
        .find(|(pid, _, _)| pid == id)
        .map(|(_, _, s)| s)
        .unwrap_or_default()
}

fn set_enabled_internal(app: &AppHandle, ctx: &BackendCtx, id: &str, enabled: bool) {
    if !plugins::plugin_exists(id) {
        return;
    }
    ctx.settings.set_plugin(id, Some(enabled), None);
    after_plugin_change(app, ctx, id);
    emit_plugins_changed(app);
}

/// Validated settings change: unknown plugins/keys and wrongly typed values are dropped, masked secrets are
/// never stored over the real value, and an equalizer preset change brings its bands along.
fn set_settings_internal(app: &AppHandle, ctx: &BackendCtx, id: &str, patch: HashMap<String, SettingValue>) {
    let Some(mut patch) = plugins::sanitize_patch(id, patch) else { return };
    patch.retain(|k, v| {
        let masked = matches!(v, SettingValue::String(s) if s.chars().all(|c| c == '\u{2022}') && !s.is_empty());
        // The Stream Deck token only changes through "Regenerate token".
        !(masked && ctx.settings.is_secret_key(id, k)) && !(id == stream_deck_api::PLUGIN_ID && k == "token")
    });
    if id == equalizer::PLUGIN_ID {
        let current = effective_plugin_settings(&ctx.settings, id);
        equalizer::adjust_patch(&current, &mut patch);
    }
    if patch.is_empty() {
        return;
    }
    ctx.settings.set_plugin(id, None, Some(patch));
    after_plugin_change(app, ctx, id);
    emit_plugins_changed(app);
}

#[tauri::command]
pub fn plugins_set_enabled(app: AppHandle, ctx: State<BackendCtx>, id: String, enabled: bool) {
    set_enabled_internal(&app, &ctx, &id, enabled);
}

#[tauri::command]
pub fn plugins_set_settings(
    app: AppHandle,
    ctx: State<BackendCtx>,
    id: String,
    patch: HashMap<String, SettingValue>,
) {
    set_settings_internal(&app, &ctx, &id, patch);
}

fn plugins_list_internal(ctx: &BackendCtx) -> Vec<PluginInfo> {
    let status_of = |id: &str| -> HashMap<String, SettingValue> {
        match id {
            stream_deck_api::PLUGIN_ID => ctx.sd_state.status_map(),
            sleep_timer::PLUGIN_ID => ctx.sleep_timer.status().to_map(),
            hotkeys::PLUGIN_ID => HashMap::from([(
                "problems".to_string(),
                SettingValue::String(ctx.hotkeys.problems_json()),
            )]),
            _ => HashMap::new(),
        }
    };
    plugins::list_plugins(&ctx.settings, true, &status_of)
}

fn start_sleep_timer(ctx: &BackendCtx, value: &str) -> bool {
    if !plugin_enabled(&ctx.settings, sleep_timer::PLUGIN_ID) {
        return false;
    }
    let s = effective_plugin_settings(&ctx.settings, sleep_timer::PLUGIN_ID);
    let custom = match s.get("customMinutes") {
        Some(SettingValue::Number(n)) => *n,
        _ => 45.0,
    };
    match SleepMode::parse(value, custom) {
        Some(mode) => {
            ctx.sleep_timer.start(mode);
            true
        }
        None => false,
    }
}

#[tauri::command(async)]
pub fn plugins_run_action(app: AppHandle, ctx: State<BackendCtx>, id: String, action_id: String) -> Result<(), String> {
    match (id.as_str(), action_id.as_str()) {
        (hotkeys::PLUGIN_ID, "suspend") => hotkeys::suspend(&app),
        (hotkeys::PLUGIN_ID, "resume") => hotkeys::resume(&app),
        (sleep_timer::PLUGIN_ID, "start") => {
            let s = effective_plugin_settings(&ctx.settings, sleep_timer::PLUGIN_ID);
            let duration = match s.get("duration") {
                Some(SettingValue::String(d)) => d.clone(),
                _ => "30".into(),
            };
            start_sleep_timer(&ctx, &duration);
        }
        (sleep_timer::PLUGIN_ID, "cancel") => ctx.sleep_timer.cancel(),
        (stream_deck_api::PLUGIN_ID, "connect") => ctx.sd_state.arm(),
        (stream_deck_api::PLUGIN_ID, "regenerate") => ctx.sd_state.regenerate(),
        (stream_deck_api::PLUGIN_ID, "download-plugin") => {
            return open::that(stream_deck_api::PLUGIN_DOWNLOAD_URL).map_err(|e| e.to_string());
        }
        _ => return Ok(()),
    }
    emit_plugins_changed(&app);
    Ok(())
}

/// Runs a whitelisted command id from the Stream Deck `/command` route (the Electron command registry's ids).
/// Returns false when the command does not exist or its plugin is off.
pub fn run_app_command(app: &AppHandle, id: &str) -> bool {
    let Some(ctx) = app.try_state::<BackendCtx>() else { return false };
    if let Some(preset) = id.strip_prefix("eq:preset:") {
        if !plugin_enabled(&ctx.settings, equalizer::PLUGIN_ID) || equalizer::preset(preset).is_none() {
            return false;
        }
        set_settings_internal(app, &ctx, equalizer::PLUGIN_ID, HashMap::from([("preset".into(), SettingValue::String(preset.into()))]));
        return true;
    }
    if let Some(preset) = id.strip_prefix("eq:toggle:") {
        let Some(p) = equalizer::preset(preset) else { return false };
        let current = effective_plugin_settings(&ctx.settings, equalizer::PLUGIN_ID);
        let active = plugin_enabled(&ctx.settings, equalizer::PLUGIN_ID)
            && matches!(current.get("preset"), Some(SettingValue::String(s)) if s == p.id);
        if active {
            // Pressing the active preset again switches the EQ off.
            set_enabled_internal(app, &ctx, equalizer::PLUGIN_ID, false);
        } else {
            set_enabled_internal(app, &ctx, equalizer::PLUGIN_ID, true);
            set_settings_internal(app, &ctx, equalizer::PLUGIN_ID, HashMap::from([("preset".into(), SettingValue::String(p.id.into()))]));
        }
        return true;
    }
    if let Some(value) = id.strip_prefix("sleep:start:") {
        return start_sleep_timer(&ctx, value);
    }
    if let Some(value) = id.strip_prefix("sleep:toggle:") {
        if ctx.sleep_timer.is_active() {
            ctx.sleep_timer.cancel();
            return true;
        }
        return start_sleep_timer(&ctx, value);
    }
    match id {
        "sleep:cancel" => {
            if !plugin_enabled(&ctx.settings, sleep_timer::PLUGIN_ID) {
                return false;
            }
            ctx.sleep_timer.cancel();
        }
        "app:mini-player" => win_toggle_mini(app.clone(), ctx),
        "playback:shuffle" => exec_ytm_command(app, json!({ "type": "shuffle" })),
        "playback:repeat" => exec_ytm_command(app, json!({ "type": "repeat" })),
        _ => return false,
    }
    true
}

#[tauri::command]
pub fn plugins_reveal_secret(ctx: State<BackendCtx>, id: String, key: String) -> String {
    if !ctx.settings.is_secret_key(&id, &key) {
        return String::new();
    }
    ctx.settings
        .get_plugin(&id)
        .settings
        .and_then(|m| match m.get(&key) {
            Some(SettingValue::String(s)) => Some(s.clone()),
            _ => None,
        })
        .unwrap_or_default()
}

#[tauri::command]
pub fn general_get(ctx: State<BackendCtx>) -> GeneralSettings {
    ctx.settings.get_general()
}

#[tauri::command]
pub fn general_set(ctx: State<BackendCtx>, patch: serde_json::Value) -> GeneralSettings {
    ctx.settings.set_general(patch)
}

#[tauri::command]
pub fn account_sign_in(app: AppHandle) {
    if let Some(w) = app.get_webview_window("signin") {
        let _ = w.show();
        let _ = w.set_focus();
    } else {
        let _ = WebviewWindowBuilder::new(
            &app,
            "signin",
            WebviewUrl::External("https://accounts.google.com/ServiceLogin?service=youtube".parse().unwrap()),
        )
        .title("Sign in to Google")
        .inner_size(500.0, 680.0)
        .build();
    }
}

#[tauri::command]
pub fn account_sign_out(app: AppHandle) -> bool {
    if let Some(wv) = app.get_webview("ytm") {
        let _ = wv.clear_all_browsing_data();
        let _ = wv.eval("window.location.href = 'https://music.youtube.com';");
    }
    true
}

#[tauri::command]
pub fn account_clear_cache(app: AppHandle) {
    if let Some(wv) = app.get_webview("ytm") {
        let _ = wv.eval("window.location.reload();");
    }
}

#[tauri::command]
pub fn account_open_browser() {
    let _ = open::that("https://music.youtube.com");
}

#[tauri::command]
pub fn account_import_cookies(_text: String) -> CookieImportResult {
    CookieImportResult {
        ok: false,
        imported: 0,
        skipped: 0,
        message: "Use 'Sign in' button — WebView2 shares your Google session automatically.".to_string(),
    }
}

#[tauri::command(async)]
pub fn backup_export(app: AppHandle, ctx: State<BackendCtx>) -> String {
    let Ok(json) = ctx.settings.export_json(&plugins::effective_settings(&ctx.settings)) else {
        return "Failed to serialize settings.".to_string();
    };
    if let Some(path) = app
        .dialog()
        .file()
        .set_file_name("ytm-desktop-settings.json")
        .add_filter("JSON", &["json"])
        .blocking_save_file()
    {
        if let Some(p) = path.as_path() {
            return match std::fs::write(p, json) {
                Ok(()) => format!("Exported settings to {}", p.display()),
                Err(e) => format!("Could not write {}: {e}", p.display()),
            };
        }
    }
    "Export cancelled.".to_string()
}

#[tauri::command(async)]
pub fn backup_import(app: AppHandle, ctx: State<BackendCtx>) -> String {
    let Some(path) = app.dialog().file().add_filter("JSON", &["json"]).blocking_pick_file() else {
        return "Import cancelled.".to_string();
    };
    let Some(p) = path.as_path() else {
        return "Import cancelled.".to_string();
    };
    let raw = match std::fs::metadata(p) {
        Ok(m) if m.len() > 4 * 1024 * 1024 => return "The file is too large to be a settings backup.".to_string(),
        _ => match std::fs::read_to_string(p) {
            Ok(raw) => raw,
            Err(e) => return format!("Could not read the file: {e}"),
        },
    };
    match ctx.settings.import_json(&raw, plugins::sanitize_patch) {
        Ok(count) => {
            ctx.shared.lyrics_changed.notify_one();
            ctx.shared.discord_changed.notify_one();
            ctx.sd_state.restart();
            if !plugin_enabled(&ctx.settings, sleep_timer::PLUGIN_ID) {
                ctx.sleep_timer.cancel();
            }
            hotkeys::apply(&app);
            player_bar::apply(&app, &ctx.settings);
            apply_ytm_styles(&app, &ctx.settings);
            let _ = app.emit("appearance:vars", get_appearance_vars(&ctx.settings));
            emit_plugins_changed(&app);
            format!("Settings imported ({count} values).")
        }
        Err(e) => e,
    }
}

#[tauri::command]
pub fn nav_back(app: AppHandle) {
    if let Some(wv) = app.get_webview("ytm") {
        let _ = wv.eval("window.history.back();");
    }
}

#[tauri::command]
pub fn nav_forward(app: AppHandle) {
    if let Some(wv) = app.get_webview("ytm") {
        let _ = wv.eval("window.history.forward();");
    }
}

#[tauri::command]
pub fn nav_get(ctx: State<BackendCtx>) -> NavState {
    ctx.shared.nav.read().clone()
}

#[tauri::command(async)]
pub fn popover_show(app: AppHandle, ctx: State<BackendCtx>, kind: String) {
    *ctx.shared.current_popover.write() = Some(kind.clone());
    let _ = app.emit("popover:show", &kind);
    if let Some(w) = app.get_window("main") {
        layout_children(&w, &ctx.shared);
    }
}

#[tauri::command]
pub fn popover_get(ctx: State<BackendCtx>) -> Option<String> {
    ctx.shared.current_popover.read().clone()
}

#[tauri::command]
pub fn popover_close(app: AppHandle, ctx: State<BackendCtx>) {
    *ctx.shared.current_popover.write() = None;
    if let Some(w) = app.get_window("main") {
        layout_children(&w, &ctx.shared);
    }
}

#[tauri::command]
pub fn pair_prompt(ctx: State<BackendCtx>) -> Option<PairPrompt> {
    ctx.shared.pending_pair_prompt.read().clone()
}

#[tauri::command]
pub fn pair_answer(app: AppHandle, ctx: State<BackendCtx>, id: String, allow: bool) {
    if !plugins::stream_deck_api::finish_pair(&ctx.shared, &id, allow) {
        return;
    }
    if let Some(w) = app.get_window("main") {
        layout_children(&w, &ctx.shared);
    }
}

#[tauri::command(async)]
pub fn palette_open(app: AppHandle, ctx: State<BackendCtx>) {
    *ctx.shared.palette_visible.write() = true;
    let _ = app.emit("palette:show", ());
    if let Some(w) = app.get_window("main") {
        layout_children(&w, &ctx.shared);
    }
}

#[tauri::command]
pub fn palette_close(app: AppHandle, ctx: State<BackendCtx>) {
    *ctx.shared.palette_visible.write() = false;
    if let Some(w) = app.get_window("main") {
        layout_children(&w, &ctx.shared);
    }
}

#[tauri::command]
pub fn palette_list() -> Vec<CommandInfo> {
    vec![
        CommandInfo { id: "playback:toggle".into(), title: "Play / Pause".into(), group: "Playback".into(), keywords: "play pause".into() },
        CommandInfo { id: "playback:next".into(), title: "Next Track".into(), group: "Playback".into(), keywords: "next skip".into() },
        CommandInfo { id: "playback:previous".into(), title: "Previous Track".into(), group: "Playback".into(), keywords: "prev back".into() },
        CommandInfo { id: "app:lyrics".into(), title: "Toggle Lyrics".into(), group: "View".into(), keywords: "lyrics".into() },
        CommandInfo { id: "app:mini-player".into(), title: "Toggle Mini Player".into(), group: "View".into(), keywords: "mini player".into() },
        CommandInfo { id: "app:settings".into(), title: "Open Settings".into(), group: "App".into(), keywords: "settings preferences".into() },
        CommandInfo { id: "sleep:30".into(), title: "Sleep Timer: 30 minutes".into(), group: "Sleep Timer".into(), keywords: "sleep 30".into() },
        CommandInfo { id: "sleep:cancel".into(), title: "Cancel Sleep Timer".into(), group: "Sleep Timer".into(), keywords: "sleep cancel".into() },
    ]
}

#[tauri::command(async)]
pub fn palette_run(app: AppHandle, ctx: State<BackendCtx>, id: String, _arg: Option<String>) {
    match id.as_str() {
        "playback:toggle" => exec_ytm_command(&app, json!({ "type": "toggle" })),
        "playback:next" => exec_ytm_command(&app, json!({ "type": "next" })),
        "playback:previous" => exec_ytm_command(&app, json!({ "type": "previous" })),
        "app:lyrics" => lyrics_toggle(app.clone(), ctx.clone()),
        "app:mini-player" => win_toggle_mini(app.clone(), ctx.clone()),
        "app:settings" => win_open_settings(app.clone(), ctx.clone(), None),
        "sleep:30" => {
            start_sleep_timer(&ctx, "30");
        }
        "sleep:cancel" => ctx.sleep_timer.cancel(),
        _ => {}
    }
    *ctx.shared.palette_visible.write() = false;
    if let Some(w) = app.get_window("main") {
        layout_children(&w, &ctx.shared);
    }
}

#[tauri::command]
pub fn lyrics_get(ctx: State<BackendCtx>) -> LyricsPayload {
    ctx.shared.lyrics.read().clone()
}

#[tauri::command(async)]
pub fn lyrics_toggle(app: AppHandle, ctx: State<BackendCtx>) {
    {
        let mut visible = ctx.shared.lyrics_visible.write();
        *visible = !*visible;
    }
    ctx.shared.lyrics_changed.notify_one();
    if let Some(w) = app.get_window("main") {
        layout_children(&w, &ctx.shared);
    }
}

#[tauri::command]
pub fn lyrics_close(app: AppHandle, ctx: State<BackendCtx>) {
    *ctx.shared.lyrics_visible.write() = false;
    ctx.shared.lyrics_changed.notify_one();
    if let Some(w) = app.get_window("main") {
        layout_children(&w, &ctx.shared);
    }
}

#[tauri::command]
pub fn appearance_get(ctx: State<BackendCtx>) -> HashMap<String, String> {
    get_appearance_vars(&ctx.settings)
}

#[tauri::command]
pub fn updates_get(ctx: State<BackendCtx>) -> UpdateStatus {
    ctx.shared.updates.read().clone()
}

#[tauri::command]
pub async fn updates_check(app: AppHandle, ctx: State<'_, BackendCtx>) -> Result<UpdateStatus, String> {
    Ok(check_for_updates(&app, &ctx.shared).await)
}

#[tauri::command]
pub fn updates_download(ctx: State<BackendCtx>) -> UpdateStatus {
    let _ = open::that("https://github.com/Sharkjpg/YTM/releases/latest");
    ctx.shared.updates.read().clone()
}

#[tauri::command]
pub fn updates_install(ctx: State<BackendCtx>) -> UpdateStatus {
    ctx.shared.updates.read().clone()
}

#[tauri::command]
pub fn updates_open_installer() -> bool {
    open::that("https://github.com/Sharkjpg/YTM/releases/latest").is_ok()
}
