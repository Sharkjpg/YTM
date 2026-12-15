//! Discord Rich Presence over Discord's local IPC (port of src/plugins/discord/rpc.ts).
//! One persistent connection: handshake, wait for READY, answer PINGs, send rate-limited and de-duplicated
//! SET_ACTIVITY frames, reconnect with backoff when Discord is not running, clear the presence when disabled.
//! Wire format: [opcode u32 LE][length u32 LE][JSON utf-8].

use crate::settings::SettingsStore;
use crate::state::{AppSharedState, PlayerState, SettingValue};
use serde_json::{json, Value};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

pub const PLUGIN_ID: &str = "discord";
const DEFAULT_APP_ID: &str = "1299449437820223548";
const OP_HANDSHAKE: u32 = 0;
const OP_FRAME: u32 = 1;
const OP_CLOSE: u32 = 2;
const OP_PING: u32 = 3;
const OP_PONG: u32 = 4;
const MAX_FRAME_BYTES: usize = 64 * 1024;
const MIN_UPDATE_INTERVAL: Duration = Duration::from_secs(4);
const REFRESH_INTERVAL: Duration = Duration::from_secs(60);
const READY_TIMEOUT: Duration = Duration::from_secs(5);
const BACKOFF_MIN: Duration = Duration::from_secs(8);
const BACKOFF_MAX: Duration = Duration::from_secs(120);

trait Pipe: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> Pipe for T {}

#[derive(Debug, PartialEq)]
struct Frame {
    op: u32,
    data: Value,
}

fn encode_frame(op: u32, payload: &Value) -> Vec<u8> {
    let body = payload.to_string();
    let mut buf = Vec::with_capacity(8 + body.len());
    buf.extend_from_slice(&op.to_le_bytes());
    buf.extend_from_slice(&(body.len() as u32).to_le_bytes());
    buf.extend_from_slice(body.as_bytes());
    buf
}

/// Takes every complete frame out of `buf`; Err on a corrupt or oversized header (drop the connection).
fn decode_frames(buf: &mut Vec<u8>) -> Result<Vec<Frame>, ()> {
    let mut frames = Vec::new();
    while buf.len() >= 8 {
        let op = u32::from_le_bytes([buf[0], buf[1], buf[2], buf[3]]);
        let len = u32::from_le_bytes([buf[4], buf[5], buf[6], buf[7]]) as usize;
        if len > MAX_FRAME_BYTES || op > OP_PONG {
            return Err(());
        }
        if buf.len() < 8 + len {
            break;
        }
        let data = serde_json::from_slice(&buf[8..8 + len]).unwrap_or(Value::Null);
        buf.drain(..8 + len);
        frames.push(Frame { op, data });
    }
    Ok(frames)
}

#[cfg(windows)]
async fn open_pipe(index: u8) -> Option<Box<dyn Pipe>> {
    let name = format!(r"\\.\pipe\discord-ipc-{index}");
    tokio::net::windows::named_pipe::ClientOptions::new()
        .open(name)
        .ok()
        .map(|p| Box::new(p) as Box<dyn Pipe>)
}

#[cfg(unix)]
async fn open_pipe(index: u8) -> Option<Box<dyn Pipe>> {
    let dir = std::env::var_os("XDG_RUNTIME_DIR")
        .or_else(|| std::env::var_os("TMPDIR"))
        .map(std::path::PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    tokio::net::UnixStream::connect(dir.join(format!("discord-ipc-{index}")))
        .await
        .ok()
        .map(|p| Box::new(p) as Box<dyn Pipe>)
}

#[cfg(not(any(windows, unix)))]
async fn open_pipe(_index: u8) -> Option<Box<dyn Pipe>> {
    None
}

struct Conn {
    pipe: Box<dyn Pipe>,
    buf: Vec<u8>,
    app_id: String,
}

impl Conn {
    async fn send(&mut self, op: u32, payload: &Value) -> bool {
        self.pipe.write_all(&encode_frame(op, payload)).await.is_ok()
    }

    /// Reads whatever is available and answers PING / honours CLOSE. A single `read`, so it is cancel-safe.
    /// False = the connection is gone.
    async fn pump(&mut self) -> bool {
        let mut chunk = [0u8; 2048];
        match self.pipe.read(&mut chunk).await {
            Ok(0) | Err(_) => false,
            Ok(n) => {
                self.buf.extend_from_slice(&chunk[..n]);
                let Ok(frames) = decode_frames(&mut self.buf) else { return false };
                for f in frames {
                    match f.op {
                        OP_PING => {
                            if !self.send(OP_PONG, &f.data).await {
                                return false;
                            }
                        }
                        OP_CLOSE => return false,
                        _ => {}
                    }
                }
                true
            }
        }
    }

    /// Connects to the first pipe Discord answers on, handshakes and waits for the READY dispatch.
    async fn open(app_id: &str) -> Option<Self> {
        for index in 0..10u8 {
            let Some(pipe) = open_pipe(index).await else { continue };
            let mut conn = Conn { pipe, buf: Vec::new(), app_id: app_id.to_string() };
            if !conn.send(OP_HANDSHAKE, &json!({ "v": 1, "client_id": app_id })).await {
                continue;
            }
            let ready = tokio::time::timeout(READY_TIMEOUT, async {
                let mut chunk = [0u8; 2048];
                loop {
                    let n = conn.pipe.read(&mut chunk).await.ok().filter(|n| *n > 0)?;
                    conn.buf.extend_from_slice(&chunk[..n]);
                    for f in decode_frames(&mut conn.buf).ok()? {
                        match f.op {
                            OP_FRAME if f.data.get("evt").and_then(Value::as_str) == Some("READY") => return Some(()),
                            OP_CLOSE => return None,
                            _ => {}
                        }
                    }
                }
            })
            .await;
            if matches!(ready, Ok(Some(()))) {
                return Some(conn);
            }
        }
        None
    }

    async fn set_activity(&mut self, activity: &Option<Value>) -> bool {
        let mut args = json!({ "pid": std::process::id() });
        if let Some(a) = activity {
            args["activity"] = a.clone();
        }
        let frame = json!({ "cmd": "SET_ACTIVITY", "args": args, "nonce": uuid::Uuid::new_v4().to_string() });
        self.send(OP_FRAME, &frame).await
    }

    /// Clears the presence, then says goodbye.
    async fn close(mut self) {
        let _ = self.set_activity(&None).await;
        let _ = self.send(OP_CLOSE, &json!({})).await;
        let _ = self.pipe.shutdown().await;
    }
}

struct Options {
    enabled: bool,
    app_id: Option<String>,
    show_button: bool,
}

fn options(settings: &SettingsStore) -> Options {
    let rec = settings.get_plugin(PLUGIN_ID);
    let map = rec.settings.unwrap_or_default();
    let app_id = match map.get("appId") {
        Some(SettingValue::String(s)) if !s.trim().is_empty() => s.trim().to_string(),
        _ => DEFAULT_APP_ID.to_string(),
    };
    let valid = (17..=20).contains(&app_id.len()) && app_id.bytes().all(|b| b.is_ascii_digit());
    Options {
        enabled: rec.enabled.unwrap_or(true),
        app_id: valid.then_some(app_id),
        show_button: !matches!(map.get("showButton"), Some(SettingValue::Bool(false))),
    }
}

/// Discord needs 2..128 characters for details/state.
fn field(text: &str, fallback: &str) -> String {
    let clean: String = text.chars().map(|c| if c.is_control() { ' ' } else { c }).collect();
    let t: String = clean.trim().chars().take(128).collect();
    match t.chars().count() {
        0 => fallback.to_string(),
        1 => format!("{t}\u{200b}"),
        _ => t,
    }
}

/// Player state -> presence (None = clear it). Mirrors buildActivity in rpc.ts (no presence while paused).
fn build_activity(s: &PlayerState, show_button: bool, now_secs: i64) -> Option<Value> {
    if !s.has_track || s.is_ad || s.title.is_empty() || !s.is_playing {
        return None;
    }
    let mut act = json!({
        "type": 2,
        "details": field(&s.title, "Unknown track"),
        "state": field(&s.artist, "Unknown artist"),
        "instance": false,
    });
    if s.duration > 0.0 && s.duration.is_finite() && s.current_time.is_finite() {
        let start = now_secs - s.current_time.max(0.0).floor() as i64;
        act["timestamps"] = json!({ "start": start, "end": start + s.duration.round() as i64 });
    }
    let art = if s.artwork_url.starts_with("https://") && s.artwork_url.len() <= 256 { s.artwork_url.as_str() } else { "ytm" };
    act["assets"] = json!({ "large_image": art, "large_text": field(&s.album, "YouTube Music") });
    let id_ok = (6..=20).contains(&s.video_id.len())
        && s.video_id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
    if show_button && id_ok {
        act["buttons"] = json!([{
            "label": "Listen on YouTube Music",
            "url": format!("https://music.youtube.com/watch?v={}", s.video_id)
        }]);
    }
    Some(act)
}

fn meaningful_change(a: &PlayerState, b: &PlayerState) -> bool {
    a.title != b.title
        || a.artist != b.artist
        || a.album != b.album
        || a.artwork_url != b.artwork_url
        || a.is_playing != b.is_playing
        || a.has_track != b.has_track
        || a.is_ad != b.is_ad
        || a.video_id != b.video_id
        || (a.duration > 0.0) != (b.duration > 0.0)
}

fn unix_secs() -> i64 {
    (crate::state::now_ms() / 1000) as i64
}

pub fn spawn_discord_worker(shared: Arc<AppSharedState>, settings: Arc<SettingsStore>) {
    tauri::async_runtime::spawn(async move {
        let mut rx = shared.player_tx.subscribe();
        let mut conn: Option<Conn> = None;
        let mut backoff = BACKOFF_MIN;
        let mut retry_at: Option<tokio::time::Instant> = None;
        // What Discord should show (None = nothing), what it was last sent, and when.
        let mut last_state = shared.player.read().clone();
        let mut opts = options(&settings);
        let mut wanted: Option<Value> = build_activity(&last_state, opts.show_button, unix_secs());
        let mut sent: Option<Option<Value>> = None;
        let mut last_sent_at: Option<Instant> = None;
        // Where playback was at a known instant, to tell a seek from normal progress.
        let mut anchor = (Instant::now(), last_state.current_time);

        loop {
            let need_conn = opts.enabled && opts.app_id.is_some();
            let stale = conn.as_ref().is_some_and(|c| Some(&c.app_id) != opts.app_id.as_ref());
            if (!need_conn || stale) && conn.is_some() {
                if let Some(c) = conn.take() {
                    c.close().await;
                }
                sent = None;
                retry_at = None;
            }

            if need_conn && conn.is_none() && retry_at.is_none_or(|at| tokio::time::Instant::now() >= at) {
                if let Some(c) = Conn::open(opts.app_id.as_deref().unwrap_or_default()).await {
                    conn = Some(c);
                    backoff = BACKOFF_MIN;
                    retry_at = None;
                    sent = None;
                    last_sent_at = None;
                } else {
                    retry_at = Some(tokio::time::Instant::now() + backoff);
                    backoff = (backoff * 2).min(BACKOFF_MAX);
                }
            }

            // Send the latest presence when it differs, at most once per MIN_UPDATE_INTERVAL (latest wins).
            let mut flush_at = None;
            if let Some(c) = conn.as_mut() {
                if sent.as_ref() != Some(&wanted) {
                    let ready_at = last_sent_at.map(|t| t + MIN_UPDATE_INTERVAL);
                    if ready_at.is_none_or(|t| Instant::now() >= t) {
                        if c.set_activity(&wanted).await {
                            sent = Some(wanted.clone());
                            last_sent_at = Some(Instant::now());
                        } else {
                            conn = None;
                            sent = None;
                            retry_at = Some(tokio::time::Instant::now() + Duration::from_millis(400));
                            continue;
                        }
                    } else {
                        flush_at = ready_at.map(tokio::time::Instant::from_std);
                    }
                }
            }

            let refresh_at = (conn.is_some() && wanted.is_some())
                .then(|| tokio::time::Instant::from_std(last_sent_at.unwrap_or_else(Instant::now) + REFRESH_INTERVAL));
            let wake_at = [flush_at, refresh_at, retry_at.filter(|_| need_conn && conn.is_none())]
                .into_iter()
                .flatten()
                .min();

            tokio::select! {
                alive = async {
                    match conn.as_mut() {
                        Some(c) => c.pump().await,
                        None => std::future::pending().await,
                    }
                } => {
                    if !alive {
                        conn = None;
                        sent = None;
                        retry_at = Some(tokio::time::Instant::now() + Duration::from_millis(400));
                    }
                }
                next = shared.recv_player(&mut rx) => {
                    let Some(next) = next else { break };
                    let expected = anchor.1 + if last_state.is_playing { anchor.0.elapsed().as_secs_f64() } else { 0.0 };
                    let seeked = next.is_playing && (expected - next.current_time).abs() > 3.0;
                    if meaningful_change(&last_state, &next) || seeked {
                        wanted = build_activity(&next, opts.show_button, unix_secs());
                    }
                    if meaningful_change(&last_state, &next) || seeked || !next.is_playing {
                        anchor = (Instant::now(), next.current_time);
                    }
                    last_state = next;
                }
                _ = shared.discord_changed.notified() => {
                    opts = options(&settings);
                    wanted = build_activity(&last_state, opts.show_button, unix_secs());
                }
                _ = async {
                    match wake_at {
                        Some(at) => tokio::time::sleep_until(at).await,
                        None => std::future::pending().await,
                    }
                } => {
                    // The periodic refresh keeps the end timestamp honest when the track length arrived late.
                    if refresh_at.is_some_and(|at| tokio::time::Instant::now() >= at) {
                        anchor = (Instant::now(), last_state.current_time);
                        wanted = build_activity(&last_state, opts.show_button, unix_secs());
                        sent = None;
                    }
                }
            }
        }
        if let Some(c) = conn.take() {
            c.close().await;
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frames_round_trip_across_chunks() {
        let mut stream = encode_frame(OP_FRAME, &json!({ "evt": "READY" }));
        stream.extend(encode_frame(OP_PING, &json!({ "n": 1 })));
        let mut buf = stream[..5].to_vec();
        assert!(decode_frames(&mut buf).unwrap().is_empty());
        buf.extend_from_slice(&stream[5..]);
        let frames = decode_frames(&mut buf).unwrap();
        assert_eq!(frames.len(), 2);
        assert_eq!(frames[0].data["evt"], "READY");
        assert_eq!(frames[1].op, OP_PING);
        assert!(buf.is_empty());
        let mut bad = encode_frame(9, &json!({}));
        assert!(decode_frames(&mut bad).is_err());
    }

    #[test]
    fn activity_has_timestamps_and_clears_when_paused() {
        let mut s = PlayerState {
            has_track: true,
            is_playing: true,
            title: "Song".into(),
            artist: "A".into(),
            video_id: "abcdef123".into(),
            duration: 200.0,
            current_time: 50.0,
            ..Default::default()
        };
        let a = build_activity(&s, true, 1_000).unwrap();
        assert_eq!(a["timestamps"]["start"], 950);
        assert_eq!(a["timestamps"]["end"], 1150);
        assert_eq!(a["state"], "A\u{200b}");
        assert!(a["buttons"].is_array());
        s.is_playing = false;
        assert!(build_activity(&s, true, 1_000).is_none());
    }
}
