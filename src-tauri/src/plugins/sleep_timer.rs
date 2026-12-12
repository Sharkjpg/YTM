use crate::plugins::stream_deck_api::exec_ytm_command;
use parking_lot::Mutex;
use serde_json::json;
use tauri::async_runtime::JoinHandle;
use tauri::AppHandle;

#[derive(Default)]
pub struct SleepTimerManager {
    handle: Mutex<Option<JoinHandle<()>>>,
}

impl SleepTimerManager {
    pub fn new() -> Self {
        Self {
            handle: Mutex::new(None),
        }
    }

    pub fn start(&self, app: AppHandle, minutes: u64) {
        self.cancel();
        let h = tauri::async_runtime::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_secs(minutes * 60)).await;
            exec_ytm_command(&app, json!({ "type": "pause" }));
        });
        *self.handle.lock() = Some(h);
    }

    pub fn cancel(&self) {
        if let Some(h) = self.handle.lock().take() {
            h.abort();
        }
    }
}
