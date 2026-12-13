pub mod commands;
pub mod plugins;
pub mod settings;
pub mod state;
pub mod windows;

use commands::BackendCtx;
use plugins::discord::spawn_discord_worker;
use plugins::lyrics::spawn_lyrics_worker;
use plugins::scrobbler::spawn_scrobbler_worker;
use plugins::sleep_timer::SleepTimerManager;
use plugins::sponsorblock::spawn_sponsorblock_worker;
use plugins::stream_deck_api::{spawn_server, StreamDeckServerState};
use settings::SettingsStore;
use state::{AppSharedState, SettingValue};
use std::sync::atomic::AtomicUsize;
use std::sync::Arc;
use tauri::Manager;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Set WebView2 / Chromium flags before any WebView2 environment is created:
    // - Cap V8 heap to prevent long-session RAM bloat
    // - Enable Chromium MemorySaver & hardware video decode
    // - Cap disk/media caches
    #[cfg(windows)]
    {
        if std::env::var_os("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS").is_none() {
            std::env::set_var(
                "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS",
                "--enable-features=MemorySaver --enable-accelerated-video-decode --js-flags=--max-old-space-size=256 --disk-cache-size=52428800 --media-cache-size=52428800",
            );
        }
    }

    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            windows::show_main(app);
        }))
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(plugins::hotkeys::on_shortcut)
                .build(),
        )
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_shell::init())
        .setup(|app| {
            let data_dir = app
                .path()
                .app_data_dir()
                .unwrap_or_else(|_| dirs::data_dir().unwrap_or_default().join("YTM Desktop"));
            let _ = std::fs::create_dir_all(&data_dir);

            let settings = Arc::new(SettingsStore::new(
                data_dir.join("settings.json"),
                plugins::collect_secret_keys(),
            ));
            let shared = Arc::new(AppSharedState::new());
            let sleep_timer = Arc::new(SleepTimerManager::new());

            let sd_state = Arc::new(StreamDeckServerState {
                shared: shared.clone(),
                settings: settings.clone(),
                app: app.handle().clone(),
                ws_clients: AtomicUsize::new(0),
            });

            let ctx = BackendCtx {
                shared: shared.clone(),
                settings: settings.clone(),
                sd_state: sd_state.clone(),
                sleep_timer,
                hotkeys: Arc::new(plugins::hotkeys::HotkeyState::default()),
            };
            app.manage(ctx);
            plugins::hotkeys::apply(app.handle());

            windows::create_main_window(
                app.handle(),
                shared.clone(),
                settings.clone(),
                data_dir.join("window-state.json"),
            )?;
            windows::setup_tray(app.handle())?;

            // Start Stream Deck API server if enabled
            let sd_rec = settings.get_plugin("stream-deck-api");
            if sd_rec.enabled.unwrap_or(true) {
                let port = sd_rec
                    .settings
                    .as_ref()
                    .and_then(|m| match m.get("port") {
                        Some(SettingValue::Number(n)) => Some(*n as u16),
                        _ => None,
                    })
                    .unwrap_or(26538);
                spawn_server(sd_state, port);
            }

            // Start background plugin workers
            spawn_discord_worker(shared.clone(), settings.clone());
            spawn_lyrics_worker(app.handle().clone(), shared.clone(), settings.clone(), data_dir);
            spawn_scrobbler_worker(shared.clone(), settings.clone());
            spawn_sponsorblock_worker(app.handle().clone(), shared, settings);

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::win_minimize,
            commands::win_start_drag,
            commands::win_toggle_maximize,
            commands::win_close,
            commands::win_is_maximized,
            commands::win_open_settings,
            commands::win_close_settings,
            commands::settings_take_tab,
            commands::win_toggle_mini,
            commands::win_hide_mini,
            commands::win_pin_mini,
            commands::win_mini_mode,
            commands::viz_demand,
            commands::player_get_state,
            commands::player_command,
            commands::plugins_list,
            commands::plugins_set_enabled,
            commands::plugins_set_settings,
            commands::plugins_run_action,
            commands::plugins_reveal_secret,
            commands::general_get,
            commands::general_set,
            commands::account_sign_in,
            commands::account_sign_out,
            commands::account_clear_cache,
            commands::account_open_browser,
            commands::account_import_cookies,
            commands::backup_export,
            commands::backup_import,
            commands::nav_back,
            commands::nav_forward,
            commands::nav_get,
            commands::popover_show,
            commands::popover_get,
            commands::popover_close,
            commands::pair_prompt,
            commands::pair_answer,
            commands::palette_open,
            commands::palette_close,
            commands::palette_list,
            commands::palette_run,
            commands::lyrics_get,
            commands::lyrics_toggle,
            commands::lyrics_close,
            commands::appearance_get,
            commands::updates_get,
            commands::updates_check,
            commands::updates_download,
            commands::updates_install,
            commands::updates_open_installer,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

// Tauri links the Common Controls v6 manifest to binaries, but not the lib test harness.
#[cfg(all(test, windows, target_env = "gnu", target_arch = "x86_64"))]
#[link(name = "libresource.a", kind = "static", modifiers = "+verbatim,-bundle")]
unsafe extern "C" {}
