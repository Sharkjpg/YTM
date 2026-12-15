use crate::plugins::appearance::apply_ytm_styles;
use crate::settings::{load_window_state, save_window_state, SettingsStore, WindowState};
use crate::state::{now_ms, AppSharedState, NavState, PageSnapshot, PlayerState, ProviderId, SettingValue};
use serde::Deserialize;
use std::path::PathBuf;
use std::sync::Arc;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, TrayIconBuilder, TrayIconEvent};
use tauri::webview::WebviewBuilder;
use tauri::{AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, PhysicalSize, WebviewUrl, Window, WindowBuilder, WindowEvent};

pub const TITLEBAR_HEIGHT: f64 = 36.0;
const YTM_URL: &str = "https://music.youtube.com";
/// Messages from the music view are only taken from YouTube Music's own pages.
const YTM_ORIGIN: &str = "https://music.youtube.com";

/// Pages the music view may show (port of Electron's isFirstPartyUrl + the Google sign-in hosts, which this build
/// loads in place): https, no credentials in the URL, YouTube or one of the consent / sign-in hosts.
pub fn is_allowed_in_music_view(url: &tauri::webview::Url) -> bool {
    if url.scheme() == "about" || url.scheme() == "data" {
        return true; // about:blank and the browser's own error pages
    }
    if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    let Some(host) = url.host_str() else { return false };
    let host = host.to_ascii_lowercase();
    host == "youtube.com"
        || host.ends_with(".youtube.com")
        || matches!(
            host.as_str(),
            "consent.google.com" | "accounts.google.com" | "myaccount.google.com" | "gds.google.com"
        )
}

/// Hands a link that may not open in the app to the default browser (https only, like Electron's openExternalSafe).
fn open_externally(url: &tauri::webview::Url) {
    if url.scheme() == "https" && url.username().is_empty() && url.password().is_none() {
        let target = url.to_string();
        std::thread::spawn(move || {
            let _ = open::that(target);
        });
    }
}

fn is_ytm_message_source(source: &str) -> bool {
    source == YTM_ORIGIN || source.strip_prefix(YTM_ORIGIN).is_some_and(|rest| rest.starts_with(['/', '?', '#']))
}

/// The main window's last normal (not minimized, not maximized) bounds in logical pixels, saved on close / exit.
pub struct WindowStateTracker {
    path: PathBuf,
    normal: parking_lot::Mutex<Option<(i32, i32, u32, u32)>>,
}

/// Windows parks a minimized window at -32000.
fn is_parked(x: i32, y: i32) -> bool {
    x <= -30000 || y <= -30000
}

fn record_normal_bounds(window: &Window, tracker: &WindowStateTracker) {
    if window.is_minimized().unwrap_or(true) || window.is_maximized().unwrap_or(true) || !window.is_visible().unwrap_or(false) {
        return;
    }
    let (Ok(pos), Ok(size)) = (window.outer_position(), window.inner_size()) else { return };
    if is_parked(pos.x, pos.y) || size.width == 0 || size.height == 0 {
        return;
    }
    let sc = window.scale_factor().unwrap_or(1.0);
    *tracker.normal.lock() = Some((
        (pos.x as f64 / sc).round() as i32,
        (pos.y as f64 / sc).round() as i32,
        (size.width as f64 / sc).round() as u32,
        (size.height as f64 / sc).round() as u32,
    ));
}

/// Saves the main window's normal bounds plus whether it is maximized (so a maximized or minimized window
/// restores to its real size and place next time).
pub fn save_main_window_state(app: &AppHandle) {
    let (Some(window), Some(tracker)) = (app.get_window("main"), app.try_state::<WindowStateTracker>()) else { return };
    record_normal_bounds(&window, &tracker);
    let maximized = window.is_maximized().unwrap_or(false);
    let Some((x, y, width, height)) = *tracker.normal.lock() else { return };
    save_window_state(&tracker.path, &WindowState { width, height, x: Some(x), y: Some(y), maximized });
}

#[derive(Deserialize)]
#[serde(tag = "kind", content = "payload", rename_all = "camelCase")]
enum BridgeMsg {
    State(PageSnapshot),
    Nav(NavState),
    Viz(Vec<u8>),
    /// A player-bar add-on button was clicked.
    Action(String),
}

/// A click on one of our player-bar buttons (see player_bar.rs / ytm_bridge.js).
fn run_bar_action(app: &AppHandle, action: &str) {
    use crate::commands::{lyrics_toggle, popover_show, win_toggle_mini, BackendCtx};
    let Some(ctx) = app.try_state::<BackendCtx>() else { return };
    match action {
        "lyrics" => lyrics_toggle(app.clone(), ctx),
        "equalizer" => popover_show(app.clone(), ctx, "eq".into()),
        "sleepTimer" => popover_show(app.clone(), ctx, "sleep".into()),
        "miniPlayer" => win_toggle_mini(app.clone(), ctx),
        _ => {}
    }
}

/// Name of the WebKitGTK script message handler the page posts to (window.webkit.messageHandlers.ytmd).
#[cfg(target_os = "linux")]
const LINUX_BRIDGE_HANDLER: &str = "ytmd";

/// One message from ytm_bridge.js, whichever platform channel it came through.
#[cfg_attr(not(any(windows, target_os = "linux")), allow(dead_code))]
fn handle_bridge_message(app: &AppHandle, shared: &Arc<AppSharedState>, body: &str) {
    let Ok(msg) = serde_json::from_str::<BridgeMsg>(body) else {
        return;
    };
    match msg {
        BridgeMsg::State(snap) => {
            let next = PlayerState {
                active_provider: ProviderId::YoutubeMusic,
                has_track: snap.has_track,
                is_ad: snap.is_ad,
                video_id: snap.video_id,
                title: snap.title,
                artist: snap.artist,
                album: snap.album,
                artwork_url: snap.artwork_url,
                duration: snap.duration,
                current_time: snap.current_time,
                is_playing: snap.is_playing,
                volume: snap.volume,
                is_muted: snap.is_muted,
                like_state: snap.like_state,
                shuffle: snap.shuffle,
                repeat: snap.repeat,
                updated_at: now_ms(),
            };
            let was_playing = std::mem::replace(&mut *shared.player.write(), next.clone()).is_playing;
            if was_playing != next.is_playing && *shared.window_mode.read() == WindowMode::Tray {
                if let Some(ytm) = app.get_webview("ytm") {
                    sync_policy(&ytm, shared);
                }
            }
            let _ = shared.player_tx.send(next.clone());
            let _ = app.emit("player:state", &next);
        }
        BridgeMsg::Nav(nav) => {
            *shared.nav.write() = nav.clone();
            let _ = app.emit("nav:state", &nav);
        }
        BridgeMsg::Viz(bands) => {
            if !shared.viz_views.lock().is_empty() {
                let _ = app.emit("viz:frame", &bands);
            }
        }
        BridgeMsg::Action(action) => {
            // These create/resize webviews. Creating a WebView2 child from the main thread
            // deadlocks it (the popover stays about:blank and every IPC call hangs), so run
            // them on the worker pool exactly like the `#[tauri::command(async)]` versions.
            let app = app.clone();
            tauri::async_runtime::spawn_blocking(move || run_bar_action(&app, &action));
        }
    }
}

pub fn app_url(route: &str) -> WebviewUrl {
    WebviewUrl::App(format!("index.html#/{route}").into())
}

pub fn ensure_overlay_webview(window: &Window, name: &str, route: &str) {
    if window.get_webview(name).is_some() {
        return;
    }
    let Ok(size) = window.inner_size() else {
        return;
    };
    let scale = window.scale_factor().unwrap_or(1.0);
    let w = size.width as f64 / scale;
    let h = size.height as f64 / scale;
    let body_h = (h - TITLEBAR_HEIGHT).max(0.0);

    let (pos, sz) = match name {
        "lyrics" => {
            let lw = (w * 0.34).clamp(320.0, 480.0);
            (LogicalPosition::new((w - lw).max(0.0), TITLEBAR_HEIGHT), LogicalSize::new(lw, body_h))
        }
        "popover" => (
            LogicalPosition::new((w - 356.0).max(0.0), TITLEBAR_HEIGHT + 8.0),
            LogicalSize::new(340.0, 380.0),
        ),
        "palette" => {
            let pw = 560.0_f64.min(w - 32.0);
            let ph = 420.0_f64.min(body_h - 32.0);
            (
                LogicalPosition::new((w - pw) / 2.0, TITLEBAR_HEIGHT + 48.0),
                LogicalSize::new(pw, ph),
            )
        }
        _ => (LogicalPosition::new(0.0, TITLEBAR_HEIGHT), LogicalSize::new(w, body_h)),
    };

    let _ = window.add_child(WebviewBuilder::new(name, app_url(route)).transparent(true), pos, sz);
}

pub fn set_viz_demand(app: &AppHandle, shared: &AppSharedState, label: &str, active: bool) {
    let mut views = shared.viz_views.lock();
    let was_needed = !views.is_empty();
    if active {
        views.insert(label.to_owned());
    } else {
        views.remove(label);
    }
    let needed = !views.is_empty();
    drop(views);
    if was_needed != needed {
        if let Some(ytm) = app.get_webview("ytm") {
            let _ = ytm.eval(format!("window.__ytmdSetVizDemand?.({needed})"));
        }
    }
}

pub fn destroy_overlay_webview(window: &Window, name: &str) {
    if let Some(wv) = window.get_webview(name) {
        let shared = window.state::<crate::commands::BackendCtx>();
        set_viz_demand(window.app_handle(), &shared.shared, name, false);
        let _ = wv.close();
    }
}

/// Puts a child webview of `window` at a position and size (logical pixels).
fn place(window: &Window, view: &tauri::Webview, pos: LogicalPosition<f64>, size: LogicalSize<f64>) {
    #[cfg(target_os = "linux")]
    {
        let _ = window;
        place_in_layout(view, pos, size);
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = window;
        let _ = view.set_position(pos);
        let _ = view.set_size(size);
    }
}

/// On Linux, Tauri packs every child webview into the window's vertical GtkBox, which stacks them and ignores
/// set_position / set_size (wry only honours bounds inside a GtkFixed). So the first time a child webview is laid out
/// it moves into a GtkFixed that fills that box, and from then on it is placed there directly.
#[cfg(target_os = "linux")]
fn place_in_layout(view: &tauri::Webview, pos: LogicalPosition<f64>, size: LogicalSize<f64>) {
    let (x, y) = (pos.x.round() as i32, pos.y.round() as i32);
    let (w, h) = ((size.width.round() as i32).max(1), (size.height.round() as i32).max(1));
    let _ = view.with_webview(move |wv| {
        use gtk::prelude::*;
        let widget: gtk::Widget = wv.inner().upcast();
        let Some(parent) = widget.parent() else { return };
        if let Ok(layout) = parent.clone().downcast::<gtk::Layout>() {
            layout.move_(&widget, x, y);
        } else if let Ok(vbox) = parent.downcast::<gtk::Box>() {
            let layout = vbox
                .children()
                .into_iter()
                .find_map(|c| c.downcast::<gtk::Layout>().ok())
                .unwrap_or_else(|| {
                    let f = gtk::Layout::new(None::<&gtk::Adjustment>, None::<&gtk::Adjustment>);
                    vbox.pack_start(&f, true, true, 0);
                    f.show();
                    f
                });
            vbox.remove(&widget); // `widget` keeps its own reference, so the webview survives the move
            layout.put(&widget, x, y);
        }
        widget.set_size_request(w, h);
    });
}

pub fn layout_children(window: &Window, shared: &AppSharedState) {
    let Ok(size) = window.inner_size() else {
        return;
    };
    let scale = window.scale_factor().unwrap_or(1.0);
    let w = size.width as f64 / scale;
    let h = size.height as f64 / scale;
    let body_h = (h - TITLEBAR_HEIGHT).max(0.0);

    if let Some(tb) = window.get_webview("titlebar") {
        place(window, &tb, LogicalPosition::new(0.0, 0.0), LogicalSize::new(w, TITLEBAR_HEIGHT));
    }

    let lyrics_open = *shared.lyrics_visible.read();
    let lyrics_w = if lyrics_open { (w * 0.34).clamp(320.0, 480.0) } else { 0.0 };
    let ytm_w = (w - lyrics_w).max(0.0);

    if let Some(ytm) = window.get_webview("ytm") {
        place(window, &ytm, LogicalPosition::new(0.0, TITLEBAR_HEIGHT), LogicalSize::new(ytm_w, body_h));
    }

    if lyrics_open {
        ensure_overlay_webview(window, "lyrics", "lyrics");
        if let Some(lyr) = window.get_webview("lyrics") {
            place(window, &lyr, LogicalPosition::new(ytm_w, TITLEBAR_HEIGHT), LogicalSize::new(lyrics_w, body_h));
            let _ = lyr.show();
        }
    } else {
        destroy_overlay_webview(window, "lyrics");
    }

    if *shared.settings_visible.read() {
        ensure_overlay_webview(window, "settings", "settings");
        if let Some(settings_wv) = window.get_webview("settings") {
            place(window, &settings_wv, LogicalPosition::new(0.0, TITLEBAR_HEIGHT), LogicalSize::new(w, body_h));
            let _ = settings_wv.show();
        }
    } else {
        destroy_overlay_webview(window, "settings");
    }

    if shared.current_popover.read().is_some() {
        ensure_overlay_webview(window, "popover", "popover");
        if let Some(pop_wv) = window.get_webview("popover") {
            let pw = 340.0;
            let ph = 380.0;
            place(window, &pop_wv, LogicalPosition::new((w - pw - 16.0).max(0.0), TITLEBAR_HEIGHT + 8.0), LogicalSize::new(pw, ph));
            let _ = pop_wv.show();
        }
    } else {
        destroy_overlay_webview(window, "popover");
    }

    if *shared.palette_visible.read() {
        ensure_overlay_webview(window, "palette", "palette");
        if let Some(pal_wv) = window.get_webview("palette") {
            let pw = 560.0_f64.min(w - 32.0);
            let ph = 420.0_f64.min(body_h - 32.0);
            place(window, &pal_wv, LogicalPosition::new((w - pw) / 2.0, TITLEBAR_HEIGHT + 48.0), LogicalSize::new(pw, ph));
            let _ = pal_wv.show();
        }
    } else {
        destroy_overlay_webview(window, "palette");
    }
}

#[derive(Clone, Copy, Default, PartialEq, Eq)]
pub enum WindowMode {
    #[default]
    Foreground,
    Minimized,
    Tray,
}

impl WindowMode {
    fn policy(self, playing: bool) -> &'static str {
        match self {
            Self::Foreground => "foreground",
            Self::Minimized => "minimized",
            Self::Tray if playing => "tray-playing",
            Self::Tray => "tray-paused",
        }
    }
}

fn sync_policy(ytm: &tauri::Webview, shared: &AppSharedState) {
    let mode = *shared.window_mode.read();
    let policy = mode.policy(shared.player.read().is_playing);
    let _ = ytm.eval(format!("window.__ytmdSetPolicy?.('{policy}')"));
}

pub fn set_mode(window: &Window, shared: &AppSharedState, mode: WindowMode) {
    let previous = std::mem::replace(&mut *shared.window_mode.write(), mode);
    if previous == mode {
        return;
    }
    shared.lyrics_changed.notify_one();
    #[cfg(windows)]
    let visible = mode == WindowMode::Foreground;
    for view in window.webviews() {
        if view.label() == "ytm" {
            sync_policy(&view, shared);
        }
        #[cfg(windows)]
        let _ = view.with_webview(move |wv| unsafe {
            use webview2_com::Microsoft::Web::WebView2::Win32::{
                ICoreWebView2_19, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW,
                COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
            };
            use windows_core::Interface;
            let controller = wv.controller();
            let _ = controller.SetIsVisible(visible);
            if let Ok(core) = controller.CoreWebView2().and_then(|core| core.cast::<ICoreWebView2_19>()) {
                let _ = core.SetMemoryUsageTargetLevel(if visible {
                    COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL
                } else {
                    COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW
                });
            }
        });
    }
}

pub fn show_main(app: &AppHandle) {
    if let Some(w) = app.get_window("main") {
        let _ = w.show();
        let _ = w.unminimize();
        if let Some(ctx) = app.try_state::<crate::commands::BackendCtx>() {
            set_mode(&w, &ctx.shared, WindowMode::Foreground);
        }
        let _ = w.set_focus();
    }
}

pub fn create_main_window(
    app: &AppHandle,
    shared: Arc<AppSharedState>,
    settings: Arc<SettingsStore>,
    state_path: PathBuf,
) -> tauri::Result<()> {
    let mut saved = load_window_state(&state_path);
    if saved.x.zip(saved.y).is_some_and(|(x, y)| is_parked(x, y)) {
        // Saved by an older build while minimized: let the system place the window.
        saved.x = None;
        saved.y = None;
    }
    app.manage(WindowStateTracker {
        path: state_path.clone(),
        normal: parking_lot::Mutex::new(saved.x.zip(saved.y).map(|(x, y)| (x, y, saved.width, saved.height))),
    });
    let mut wb = WindowBuilder::new(app, "main")
        .title("YTM Desktop")
        .inner_size(saved.width as f64, saved.height as f64)
        .min_inner_size(900.0, 600.0)
        .decorations(false)
        .visible(true)
        .resizable(true);

    if let (Some(x), Some(y)) = (saved.x, saved.y) {
        wb = wb.position(x as f64, y as f64);
    }

    let window = wb.build()?;
    if saved.maximized {
        let _ = window.maximize();
    }
    let _ = window.show();
    let _ = window.set_focus();

    let scale = window.scale_factor().unwrap_or(1.0);
    let inner = window.inner_size().unwrap_or(PhysicalSize::new(1280, 820));
    let w = inner.width as f64 / scale;
    let h = inner.height as f64 / scale;
    let body_h = (h - TITLEBAR_HEIGHT).max(0.0);

    // 1. Titlebar (always present)
    window.add_child(
        WebviewBuilder::new("titlebar", app_url("titlebar")),
        LogicalPosition::new(0.0, 0.0),
        LogicalSize::new(w, TITLEBAR_HEIGHT),
    )?;

    // 2. YouTube Music WebView2 (only main player webview at startup — overlays are lazy-created!)
    let ytm_shared = shared.clone();
    let ytm_app = app.clone();
    let ytm_settings = settings.clone();
    let ytm_builder = WebviewBuilder::new(
        "ytm",
        WebviewUrl::External(YTM_URL.parse().unwrap()),
    )
    .initialization_script(include_str!("ytm_bridge.js"))
    .on_navigation(|url| {
        if is_allowed_in_music_view(url) {
            return true;
        }
        open_externally(url);
        false
    })
    .on_new_window({
        let app = app.clone();
        move |url, _features| {
            if is_allowed_in_music_view(&url) && url.scheme() == "https" {
                // Keep YouTube / sign-in popups in the music view instead of spawning a window.
                let app = app.clone();
                tauri::async_runtime::spawn(async move {
                    if let Some(ytm) = app.get_webview("ytm") {
                        let _ = ytm.navigate(url);
                    }
                });
            } else {
                open_externally(&url);
            }
            tauri::webview::NewWindowResponse::Deny
        }
    })
    .on_page_load(move |wv, payload| {
        if matches!(payload.event(), tauri::webview::PageLoadEvent::Finished) {
            sync_policy(&wv, &ytm_shared);
            apply_ytm_styles(&ytm_app, &ytm_settings);
            if !ytm_shared.viz_views.lock().is_empty() {
                let _ = wv.eval("window.__ytmdSetVizDemand?.(true)");
            }
            crate::plugins::player_bar::apply(&ytm_app, &ytm_settings);
        }
    });

    let ytm_wv = window.add_child(
        ytm_builder,
        LogicalPosition::new(0.0, TITLEBAR_HEIGHT),
        LogicalSize::new(w, body_h),
    )?;

    // The YouTube Music page reports player state, navigation, visualizer bands and player-bar clicks over a raw
    // message channel (not Tauri IPC, which stays closed to the remote page). Each platform's webview has its own
    // channel; ytm_bridge.js posts to whichever one exists, and both end up in handle_bridge_message.
    #[cfg(windows)]
    {
        let ytm_shared_msg = shared.clone();
        let ytm_app_msg = app.clone();
        let _ = ytm_wv.with_webview(move |wv| {
            use webview2_com::{take_pwstr, WebMessageReceivedEventHandler};

            unsafe {
                if let Ok(core) = wv.controller().CoreWebView2() {
                    let mut token = 0i64;
                    let _ = core.add_WebMessageReceived(
                        &WebMessageReceivedEventHandler::create(Box::new(move |_, args| {
                            let Some(args) = args else {
                                return Ok(());
                            };
                            let mut source = windows_core::PWSTR::null();
                            if args.Source(&mut source).is_err() || !is_ytm_message_source(&take_pwstr(source)) {
                                return Ok(());
                            }
                            let mut raw = Default::default();
                            if args.TryGetWebMessageAsString(&mut raw).is_ok() {
                                let body = take_pwstr(raw);
                                handle_bridge_message(&ytm_app_msg, &ytm_shared_msg, &body);
                            }
                            Ok(())
                        })),
                        &mut token,
                    );
                }
            }
        });
    }

    // Linux: child webviews start stacked in the window's GtkBox; place them now rather than on the first resize.
    #[cfg(target_os = "linux")]
    layout_children(&window, &shared);

    // Linux (WebKitGTK): the page posts to window.webkit.messageHandlers.ytmd.
    #[cfg(target_os = "linux")]
    {
        let ytm_shared_msg = shared.clone();
        let ytm_app_msg = app.clone();
        let _ = ytm_wv.with_webview(move |wv| {
            use webkit2gtk::{UserContentManagerExt, WebViewExt};
            let Some(manager) = wv.inner().user_content_manager() else {
                return;
            };
            manager.connect_script_message_received(Some(LINUX_BRIDGE_HANDLER), move |_, result| {
                if let Some(value) = result.js_value() {
                    use javascriptcore::ValueExt;
                    if value.is_string() {
                        handle_bridge_message(&ytm_app_msg, &ytm_shared_msg, value.to_str().as_str());
                    }
                }
            });
            manager.register_script_message_handler(LINUX_BRIDGE_HANDLER);
        });
    }

    // Window resize / focus / close handling
    let win_clone = window.clone();
    let shared_clone = shared.clone();
    let settings_clone = settings.clone();
    let app_clone = app.clone();
    let app_state = app.clone();

    window.on_window_event(move |event| match event {
        WindowEvent::Moved(_) => {
            if let Some(tracker) = app_state.try_state::<WindowStateTracker>() {
                record_normal_bounds(&win_clone, &tracker);
            }
        }
        WindowEvent::Resized(_) => {
            if let Some(tracker) = app_state.try_state::<WindowStateTracker>() {
                record_normal_bounds(&win_clone, &tracker);
            }
            if win_clone.is_visible().unwrap_or(true) {
                if win_clone.is_minimized().unwrap_or(false) {
                    set_mode(&win_clone, &shared_clone, WindowMode::Minimized);
                } else {
                    layout_children(&win_clone, &shared_clone);
                    set_mode(&win_clone, &shared_clone, WindowMode::Foreground);
                }
            }
            if let Ok(max) = win_clone.is_maximized() {
                let _ = app_clone.emit("win:maximized-changed", max);
            }
        }
        WindowEvent::Focused(true) if !win_clone.is_minimized().unwrap_or(false) => {
            set_mode(&win_clone, &shared_clone, WindowMode::Foreground);
        }
        WindowEvent::CloseRequested { api, .. } => {
            let tray_rec = settings_clone.get_plugin("tray");
            let tray_enabled = tray_rec.enabled.unwrap_or(true);
            let min_on_close = tray_rec
                .settings
                .as_ref()
                .and_then(|m| match m.get("minimizeOnClose") {
                    Some(SettingValue::Bool(b)) => Some(*b),
                    _ => None,
                })
                .unwrap_or(true);

            save_main_window_state(&app_state);

            if tray_enabled && min_on_close {
                api.prevent_close();
                set_mode(&win_clone, &shared_clone, WindowMode::Tray);
                let _ = win_clone.hide();
            }
        }
        _ => {}
    });

    Ok(())
}

pub fn setup_tray(app: &AppHandle) -> tauri::Result<()> {
    let show_i = MenuItem::with_id(app, "show", "Show YTM Desktop", true, None::<&str>)?;
    let toggle_i = MenuItem::with_id(app, "toggle", "Play / Pause", true, None::<&str>)?;
    let next_i = MenuItem::with_id(app, "next", "Next Track", true, None::<&str>)?;
    let prev_i = MenuItem::with_id(app, "prev", "Previous Track", true, None::<&str>)?;
    let quit_i = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show_i, &toggle_i, &next_i, &prev_i, &quit_i])?;

    let icon = app.default_window_icon().cloned();
    let mut builder = TrayIconBuilder::new().menu(&menu).tooltip("YTM Desktop");
    if let Some(ic) = icon {
        builder = builder.icon(ic);
    }

    builder
        .on_menu_event(|app, event| match event.id.as_ref() {
            "show" => show_main(app),
            "toggle" => crate::plugins::stream_deck_api::exec_ytm_command(app, serde_json::json!({ "type": "toggle" })),
            "next" => crate::plugins::stream_deck_api::exec_ytm_command(app, serde_json::json!({ "type": "next" })),
            "prev" => crate::plugins::stream_deck_api::exec_ytm_command(app, serde_json::json!({ "type": "previous" })),
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click { button: MouseButton::Left, .. } = event {
                show_main(tray.app_handle());
            }
        })
        .build(app)?;

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn music_view_allowlist() {
        let ok = |u: &str| is_allowed_in_music_view(&u.parse().unwrap());
        assert!(ok("https://music.youtube.com/watch?v=x"));
        assert!(ok("https://www.youtube.com/"));
        assert!(ok("https://consent.youtube.com/m"));
        assert!(ok("https://consent.google.com/ml"));
        assert!(ok("https://accounts.google.com/ServiceLogin"));
        assert!(ok("about:blank"));
        assert!(!ok("http://music.youtube.com/"));
        assert!(!ok("https://evil.com/?music.youtube.com"));
        assert!(!ok("https://youtube.com.evil.com/"));
        assert!(!ok("https://user:pw@music.youtube.com/"));
        assert!(!ok("https://support.google.com/youtubemusic"));
        assert!(!ok("file:///C:/Windows"));
    }

    #[test]
    fn bridge_messages_only_from_youtube_music() {
        assert!(is_ytm_message_source("https://music.youtube.com"));
        assert!(is_ytm_message_source("https://music.youtube.com/"));
        assert!(is_ytm_message_source("https://music.youtube.com/watch?v=1"));
        assert!(!is_ytm_message_source("https://music.youtube.com.evil.com/"));
        assert!(!is_ytm_message_source("https://www.youtube.com/"));
        assert!(!is_ytm_message_source("about:blank"));
    }

    #[test]
    fn minimized_position_is_not_a_position() {
        assert!(is_parked(-32000, -32000));
        assert!(!is_parked(-1200, 40));
    }

    #[test]
    fn background_policy_distinguishes_paused_tray() {
        assert_eq!(WindowMode::Foreground.policy(false), "foreground");
        assert_eq!(WindowMode::Minimized.policy(true), "minimized");
        assert_eq!(WindowMode::Tray.policy(true), "tray-playing");
        assert_eq!(WindowMode::Tray.policy(false), "tray-paused");
    }
}
