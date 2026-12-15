//! Sleep timer (port of src/plugins/sleep-timer/timer.ts): "N minutes" or "end of the current track", a linear
//! volume fade over the last FADE_SECONDS, then pause, restore the volume and run the after-action
//! (pause / minimize / quit). The 250 ms tick only runs while a timer is active.

use crate::plugins::stream_deck_api::exec_ytm_command;
use crate::state::{now_ms, AppSharedState, SettingValue};
use parking_lot::Mutex;
use serde_json::json;
use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager};

pub const PLUGIN_ID: &str = "sleep-timer";
pub const FADE_SECONDS: f64 = 10.0;
const END_OF_TRACK_PAUSE_AT: f64 = 0.35;
const TICK: Duration = Duration::from_millis(250);

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum SleepMode {
    Minutes(u32),
    EndOfTrack,
}

impl SleepMode {
    /// "track", "custom" (uses `custom_minutes`) or a number of minutes; None when out of range (1..=1440).
    pub fn parse(value: &str, custom_minutes: f64) -> Option<Self> {
        let minutes = match value {
            "track" => return Some(Self::EndOfTrack),
            "custom" => custom_minutes,
            other => other.trim().parse::<f64>().ok()?,
        };
        (minutes.is_finite() && (1.0..=1440.0).contains(&minutes)).then(|| Self::Minutes(minutes.round() as u32))
    }

    fn label(self) -> String {
        match self {
            Self::Minutes(m) => format!("{m} min"),
            Self::EndOfTrack => "End of track".into(),
        }
    }
}

/// What the timer needs from the player.
#[derive(Clone, Debug, Default)]
pub struct TimerPlayer {
    pub video_id: String,
    pub duration: f64,
    pub current_time: f64,
    pub volume: u32,
}

#[derive(Clone, Debug, PartialEq, Default)]
pub struct SleepStatus {
    pub active: bool,
    pub mode: Option<SleepMode>,
    pub remaining: Option<f64>,
    pub fading: bool,
}

impl SleepStatus {
    fn key(&self) -> (bool, bool, Option<i64>) {
        (self.active, self.fading, self.remaining.map(|r| r.ceil() as i64))
    }

    /// The status keys the UI reads (same as the Electron plugin): active, remaining, fading, mode.
    pub fn to_map(&self) -> HashMap<String, SettingValue> {
        let mut m = HashMap::new();
        if !self.active {
            return m;
        }
        m.insert("active".into(), SettingValue::Bool(true));
        m.insert("remaining".into(), SettingValue::String(self.remaining_label()));
        m.insert("fading".into(), SettingValue::Bool(self.fading));
        m.insert("mode".into(), SettingValue::String(self.mode.map(SleepMode::label).unwrap_or_default()));
        m
    }

    pub fn remaining_label(&self) -> String {
        match (self.active, self.remaining) {
            (false, _) => String::new(),
            (true, Some(r)) => fmt_clock(r),
            (true, None) => "waiting for track…".into(),
        }
    }
}

fn fmt_clock(seconds: f64) -> String {
    let s = seconds.max(0.0).ceil() as u64;
    format!("{}:{:02}", s / 60, s % 60)
}

/// What a tick asks the player to do.
#[derive(Debug, PartialEq)]
pub enum Effect {
    SetVolume(u32),
    Pause,
    Finished,
}

/// Pure timer state machine (clock and player injected, so it is unit-testable).
#[derive(Default)]
pub struct SleepTimer {
    mode: Option<SleepMode>,
    end_at: Option<Instant>,
    start_track: String,
    base_volume: Option<u32>,
    last_sent: Option<u32>,
    status: SleepStatus,
}

impl SleepTimer {
    pub fn status(&self) -> &SleepStatus {
        &self.status
    }

    pub fn start(&mut self, mode: SleepMode, now: Instant, player: &TimerPlayer, out: &mut Vec<Effect>) {
        self.end_at = match mode {
            SleepMode::Minutes(m) => Some(now + Duration::from_secs(u64::from(m) * 60)),
            SleepMode::EndOfTrack => None,
        };
        self.mode = Some(mode);
        self.start_track = player.video_id.clone();
        self.restore_volume(out); // restarting mid-fade must not remember a faded volume
        self.base_volume = None;
        self.last_sent = None;
        self.tick(now, player, out);
    }

    pub fn cancel(&mut self, out: &mut Vec<Effect>) {
        self.restore_volume(out);
        self.reset();
    }

    fn reset(&mut self) {
        self.mode = None;
        self.end_at = None;
        self.base_volume = None;
        self.last_sent = None;
        self.status = SleepStatus::default();
    }

    fn restore_volume(&self, out: &mut Vec<Effect>) {
        if let Some(v) = self.base_volume {
            out.push(Effect::SetVolume(v));
        }
    }

    fn finish(&mut self, out: &mut Vec<Effect>) {
        if self.base_volume.is_some() {
            out.push(Effect::SetVolume(0));
        }
        out.push(Effect::Pause);
        self.restore_volume(out);
        self.reset();
        out.push(Effect::Finished);
    }

    pub fn tick(&mut self, now: Instant, player: &TimerPlayer, out: &mut Vec<Effect>) {
        let Some(mode) = self.mode else { return };
        if mode == SleepMode::EndOfTrack {
            // The song changed under us (skip / autoplay): stop now.
            if !self.start_track.is_empty() && !player.video_id.is_empty() && player.video_id != self.start_track {
                return self.finish(out);
            }
            if self.start_track.is_empty() {
                self.start_track = player.video_id.clone();
            }
        }
        let remaining = match (mode, self.end_at) {
            (SleepMode::Minutes(_), Some(end)) => Some(end.saturating_duration_since(now).as_secs_f64()),
            (SleepMode::EndOfTrack, _) if player.duration > 0.0 => Some((player.duration - player.current_time).max(0.0)),
            _ => None,
        };
        let fading = remaining.is_some_and(|r| r <= FADE_SECONDS);
        self.status = SleepStatus { active: true, mode: Some(mode), remaining, fading };
        let Some(remaining) = remaining else { return };
        let done = match mode {
            SleepMode::Minutes(_) => remaining <= 0.0,
            SleepMode::EndOfTrack => remaining <= END_OF_TRACK_PAUSE_AT,
        };
        if done {
            return self.finish(out);
        }
        if fading {
            let base = *self.base_volume.get_or_insert(player.volume);
            let target = (f64::from(base) * (remaining / FADE_SECONDS)).round().max(0.0) as u32;
            if self.last_sent != Some(target) {
                self.last_sent = Some(target);
                out.push(Effect::SetVolume(target));
            }
        }
    }
}

/// App-side owner of the timer: runs the tick task while active and applies the effects.
pub struct SleepTimerManager {
    app: AppHandle,
    shared: Arc<AppSharedState>,
    timer: Mutex<SleepTimer>,
    task: Mutex<Option<tauri::async_runtime::JoinHandle<()>>>,
}

impl SleepTimerManager {
    pub fn new(app: AppHandle, shared: Arc<AppSharedState>) -> Arc<Self> {
        Arc::new(Self {
            app,
            shared,
            timer: Mutex::new(SleepTimer::default()),
            task: Mutex::new(None),
        })
    }

    fn player(&self) -> TimerPlayer {
        let p = self.shared.player.read();
        // The page reports the position about once a second: extrapolate between reports while playing.
        let elapsed = if p.is_playing && p.updated_at > 0 {
            (now_ms().saturating_sub(p.updated_at) as f64 / 1000.0).min(2.0)
        } else {
            0.0
        };
        TimerPlayer {
            video_id: p.video_id.clone(),
            duration: p.duration,
            current_time: (p.current_time + elapsed).min(p.duration.max(p.current_time)),
            volume: p.volume,
        }
    }

    pub fn status(&self) -> SleepStatus {
        self.timer.lock().status().clone()
    }

    pub fn is_active(&self) -> bool {
        self.timer.lock().status().active
    }

    pub fn start(self: &Arc<Self>, mode: SleepMode) {
        let mut out = Vec::new();
        let player = self.player();
        self.timer.lock().start(mode, Instant::now(), &player, &mut out);
        self.apply(out);
        self.ensure_task();
        crate::commands::emit_plugins_changed(&self.app);
    }

    pub fn cancel(&self) {
        let mut out = Vec::new();
        let was_active = {
            let mut t = self.timer.lock();
            let was = t.status().active;
            t.cancel(&mut out);
            was
        };
        if let Some(task) = self.task.lock().take() {
            task.abort();
        }
        self.apply(out);
        if was_active {
            crate::commands::emit_plugins_changed(&self.app);
        }
    }

    fn ensure_task(self: &Arc<Self>) {
        let mut task = self.task.lock();
        if task.is_some() {
            return;
        }
        let me = Arc::downgrade(self);
        *task = Some(tauri::async_runtime::spawn(async move {
            loop {
                tokio::time::sleep(TICK).await;
                let Some(me) = me.upgrade() else { return };
                let mut out = Vec::new();
                let (changed, active) = {
                    let player = me.player();
                    let mut t = me.timer.lock();
                    let before = t.status().key();
                    t.tick(Instant::now(), &player, &mut out);
                    (before != t.status().key(), t.status().active)
                };
                me.apply(out);
                if changed {
                    crate::commands::emit_plugins_changed(&me.app);
                }
                if !active {
                    me.task.lock().take();
                    return;
                }
            }
        }));
    }

    fn apply(&self, effects: Vec<Effect>) {
        for effect in effects {
            match effect {
                Effect::SetVolume(v) => exec_ytm_command(&self.app, json!({ "type": "setVolume", "volume": v })),
                Effect::Pause => exec_ytm_command(&self.app, json!({ "type": "pause" })),
                Effect::Finished => self.after_action(),
            }
        }
    }

    fn after_action(&self) {
        let Some(ctx) = self.app.try_state::<crate::commands::BackendCtx>() else { return };
        let after = match ctx.settings.get_plugin(PLUGIN_ID).settings.as_ref().and_then(|m| m.get("afterAction")) {
            Some(SettingValue::String(s)) => s.clone(),
            _ => "pause".into(),
        };
        match after.as_str() {
            "minimize" => {
                if let Some(w) = self.app.get_window("main") {
                    let _ = w.minimize();
                }
            }
            "quit" => {
                // Let the page receive the pause and the volume restore before the process ends.
                let app = self.app.clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(Duration::from_millis(400)).await;
                    app.exit(0);
                });
            }
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn player(id: &str, duration: f64, current_time: f64, volume: u32) -> TimerPlayer {
        TimerPlayer { video_id: id.into(), duration, current_time, volume }
    }

    #[test]
    fn parses_durations() {
        assert_eq!(SleepMode::parse("30", 45.0), Some(SleepMode::Minutes(30)));
        assert_eq!(SleepMode::parse("custom", 45.0), Some(SleepMode::Minutes(45)));
        assert_eq!(SleepMode::parse("track", 0.0), Some(SleepMode::EndOfTrack));
        assert_eq!(SleepMode::parse("0", 0.0), None);
        assert_eq!(SleepMode::parse("abc", 0.0), None);
    }

    #[test]
    fn minutes_fade_then_pause_and_restore() {
        let t0 = Instant::now();
        let p = player("a", 200.0, 0.0, 80);
        let mut t = SleepTimer::default();
        let mut out = Vec::new();
        t.start(SleepMode::Minutes(1), t0, &p, &mut out);
        assert!(out.is_empty());
        assert_eq!(t.status().remaining_label(), "1:00");
        assert!(matches!(t.status().to_map().get("mode"), Some(SettingValue::String(s)) if s == "1 min"));
        t.tick(t0 + Duration::from_secs(55), &p, &mut out);
        assert_eq!(out, vec![Effect::SetVolume(40)]);
        assert!(t.status().fading);
        out.clear();
        t.tick(t0 + Duration::from_secs(60), &p, &mut out);
        assert_eq!(out, vec![Effect::SetVolume(0), Effect::Pause, Effect::SetVolume(80), Effect::Finished]);
        assert!(!t.status().active);
        assert!(t.status().to_map().is_empty());
    }

    #[test]
    fn end_of_track_stops_on_track_change_and_cancel_restores() {
        let t0 = Instant::now();
        let mut t = SleepTimer::default();
        let mut out = Vec::new();
        t.start(SleepMode::EndOfTrack, t0, &player("a", 100.0, 95.0, 50), &mut out);
        assert_eq!(out, vec![Effect::SetVolume(25)]);
        out.clear();
        t.cancel(&mut out);
        assert_eq!(out, vec![Effect::SetVolume(50)]);
        out.clear();
        t.start(SleepMode::EndOfTrack, t0, &player("a", 100.0, 10.0, 50), &mut out);
        t.tick(t0, &player("b", 100.0, 0.0, 50), &mut out);
        assert_eq!(out, vec![Effect::Pause, Effect::Finished]);
    }
}
