<div align="center">

# YTM Desktop

**A fast, lean YouTube Music desktop app for Windows, with built-in Elgato Stream Deck control, synced lyrics, themes and a plugin system.**

[![Release](https://img.shields.io/github/v/release/Kyszi/YTM?display_name=tag&style=flat-square&color=ff3d5a)](https://github.com/Kyszi/YTM/releases/latest)
[![License: MIT](https://img.shields.io/github/license/Kyszi/YTM?style=flat-square)](LICENSE)
[![Platform: Windows](https://img.shields.io/badge/platform-Windows%2010%20%7C%2011-0078d4?style=flat-square&logo=windows)](https://github.com/Kyszi/YTM/releases/latest)
[![Downloads](https://img.shields.io/github/downloads/Kyszi/YTM/total?style=flat-square)](https://github.com/Kyszi/YTM/releases)

<img src="docs/screenshots/home.png" alt="YTM Desktop showing the YouTube Music home page" width="900">

</div>

> Unofficial; not affiliated with Google or YouTube. You need your own YouTube Music account (free or Premium).
> Electron + TypeScript + Vite + React/Tailwind.

## Features

### YouTube Music, in its own lightweight window

YouTube Music runs in an isolated view with a persistent, per-user session, a custom title bar, back/forward navigation and a
Windows media overlay (title, artist and artwork through SMTC). Media keys work out of the box.

<img src="docs/screenshots/player.png" alt="Playing a playlist with the queue panel and player bar" width="900">

### Command palette (`Ctrl+K`)

Jump to Home / Explore / Library / Liked songs / History (the song keeps playing), search YouTube Music by typing, switch themes,
open the equalizer or the sleep timer, change speed, toggle plugins. Everything the app can do is one fuzzy search away.

<img src="docs/screenshots/command-palette.png" alt="The command palette listing playback and app commands" width="900">

### Themes and appearance

Dynamic Album Color (the UI follows the cover art), Pure OLED Black, Classic YTM Dark, or a custom theme with an accent
override, a floating-glass or docked player bar, font scale, sidebar declutter toggles, custom backgrounds and a custom CSS
editor. Everything applies live. Settings are grouped into six categories with live search.

<img src="docs/screenshots/settings-appearance.png" alt="Settings window on the Appearance and Theme page" width="900">

### Keyboard shortcuts

Eleven system-wide hotkeys (they work minimized, in the tray, or inside a game) and in-app keys, all click-to-record with
conflict detection. See the [shortcut tables](#keyboard-and-stream-deck-shortcuts) below.

<img src="docs/screenshots/settings-shortcuts.png" alt="Settings window on the Keyboard Shortcuts page" width="900">

### Mini player

Always-on-top and resizable: a 340x110 compact bar or a square album-art card with a blurred cover, a scrolling title, a
synced lyric line, a click-to-seek bar, and like / skip buttons.

<img src="docs/screenshots/mini-player.png" alt="The compact mini player" width="340">

### Also included

- **Stream Deck** support: a ready-to-install plugin plus a local REST + WebSocket API on `127.0.0.1:26538`. Pair with one click,
  no token copying (see [Stream Deck](#stream-deck)).
- **Better Lyrics**: word-by-word synced lyrics from [LRCLIB](https://lrclib.net) (YouTube's own timed lyrics as a fallback),
  click-to-seek, per-song sync offset, a side panel (`L`) and a full-screen theater (`F11`).
- **Equalizer and sound**: 10-band EQ with presets, bass boost, volume booster, loudness normalizer, fade in/out, playback speed
  0.5x-2x.
- **Sleep timer**: 5 minutes to 2 hours or end of track, with a smooth 10 s fade, then pause / minimize / quit.
- **SponsorBlock**, **Discord Rich Presence**, **Last.fm / ListenBrainz scrobbling**, **track change
  notifications**, **system tray**, **resume last song**, **"Are you still listening?" dismissal**.
- **Other Devices**: shows what you last played on your phone and lets you continue it on the PC.
- **Google sign-in that works**: *Sign in* opens the real Google sign-in page in its own window, shared with the player, so
  YouTube Music is logged in the moment it closes (cookie import from your normal browser stays as an advanced fallback).
- **Backup and share**: export or import theme, EQ and plugin preferences as JSON (secrets are never included).

Every plugin has its own toggle and settings; see the [plugin table](#plugins) for defaults.

> **Screenshots:** the images above were captured from a fresh, signed-out profile, so no account data is shown. Signed-in views
> (your library, your queue) look the same with your own content.

## Resource and performance highlights

YTM Desktop is built to stay out of your way, especially when it is minimized, in the tray, or paused:

- **Background throttling follows playback.** While audio plays, the player page is exempt from Chromium's throttling so playback,
  media keys and the Stream Deck stay instant. As soon as it pauses, throttling comes back on, and a paused, hidden player costs
  almost nothing.
- **Everything is demand-driven.** The lyrics render loop runs only while lyrics are visible and changing and stops when the tab
  is hidden. The audio graph's four
  timers (fade, speed, graph check, output device) each exist only while their feature is in use.
- **No idle polling.** In 1.0 the sleep-timer tick (250 ms) now runs only while a timer is counting down, and the Stream Deck
  pairing status check (1.5 s) runs only while a pairing is armed or waiting for approval. Page-injected checks skip work while
  the page is hidden, and "Other Devices" looks at your history only while this PC is idle and the window is visible.
- **Small footprint on disk.** One Chromium locale ships (the UI is English), the local API is a plain `node:http` server instead of
  a framework, every window has its own code bundle, and the Settings / palette / popover / lyrics windows are released 45 s after
  they close.
- **Safe by default.** The app denies every web permission it does not need, encrypts stored secrets with Windows DPAPI, and the
  local API only listens on loopback.

Measured on Windows 11 with the packaged app (private memory summed over every process, CPU as a share of one core, 30 s averages,
muted playback; ads and the YouTube page itself are included, which is why playing is not zero):

| | before | now |
| --- | --- | --- |
| Idle, window open | 438 MB, 9.2 % CPU | 424 MB, 3.3 % CPU |
| After using Settings / palette / equalizer, closed, 60 s later | 507 MB, 10 processes | 430 MB, 7 processes |
| Playing | 642 MB, 17.7 % | 560 MB, 16.9 % |
| Playing, window minimized | 645 MB, 11.5 % | 564 MB, 8.6 % |
| Paused, window minimized | 640 MB, 3.2 % | 557 MB, 0.5 % |
| Installer / installed size | 116.8 MB / 363.9 MB | 101.2 MB / 286.3 MB |

These numbers were measured on an earlier build; the 1.0 timer changes above only remove work, they add none.

## Installation and usage

### Download (recommended)

1. Open the [**Releases**](https://github.com/Kyszi/YTM/releases/latest) page and download
   **`YTM-Desktop-Setup-<version>.exe`** (installer) or **`YTM-Desktop-Portable-<version>.exe`** (no install).
2. Run it. The installer works **per user**, so **no administrator rights are needed**; you get Desktop and Start Menu shortcuts
   and a normal uninstaller.
3. Open the app and sign in with **your own Google account** (*Sign in* opens Google's sign-in page and closes itself when you are done). Your login
   stays in your Windows profile (`%APPDATA%\YTM Desktop`); nothing is shared or sent anywhere else.
4. Windows SmartScreen may say "unknown publisher" (builds are unsigned until a certificate is added): *More info, then Run
   anyway*. You can verify a download against `SHA256SUMS.txt` on the release page:
   `Get-FileHash .\YTM-Desktop-Setup-<version>.exe -Algorithm SHA256`.

Installed builds check GitHub Releases for updates (Settings, Account, Backup & Diagnostics, Updates; the startup check can be turned off). When a newer version is found you see its release notes and a **Download & Install Update** button; nothing is downloaded until you press it. If Windows or an antivirus blocks the in-app update, **Download latest installer** opens the newest Setup file in your browser. The portable build cannot replace itself: it shows the new version and opens the portable exe's download page. Trouble signing in? **Settings, Account, Backup & Diagnostics, Sign out / switch account** wipes the app's login and
site data so you can start fresh.

### Build and run from source

Requirements: **Windows 10/11** and **Node.js 24** (>= 20.19 works for the app).

```powershell
git clone https://github.com/Kyszi/YTM.git
cd YTM
npm install
npm run dev
```

> **npm 12 note:** npm 12 skips dependency install scripts, so Electron's binary may not be downloaded. `npm install`, `npm run dev`
> and `npm run dist:win` all run `scripts/ensure-electron.mjs`, which downloads it if missing (or run `npm run ensure`).

| Script | What it does |
| --- | --- |
| `npm run dev` | Electron + Vite with hot reload |
| `npm run typecheck` | `tsc --noEmit` for everything (app, tests, renderer, Stream Deck plugin) |
| `npm test` | Vitest suites (security validators, lyrics, themes, sleep timer, API, bridge, ...) |
| `npm run build` | Production build into `out/` |
| `npm run dist:win` | NSIS installer + portable `.exe` in `release/` |
| `npm run build:plugin` | Builds, validates and packs the `.streamDeckPlugin` into `stream-deck-plugin/dist/` |
| `npm run checksums -- <files>` | Writes SHA-256 sums (`node scripts/checksums.mjs release/SHA256SUMS.txt <files>`) |
| `npm run icons` | Regenerates every icon (app, tray, Stream Deck) from code |
| `npm run release` | Tags the `package.json` version (`v<version>`) and pushes it, which starts the release workflow |

### Linux (Rust/Tauri build)

The Rust build runs on Linux through WebKitGTK, which plays audio with **GStreamer**. YouTube Music streams WebM/Opus and
MP4/AAC audio, so the demuxers and decoders from GStreamer's *base* and *good* plugin sets are required. Without them every song
fails with *"This video format is not supported"* and the time shows `NaN:NaN`.

Build requirements (Debian/Ubuntu names; Arch: `webkit2gtk-4.1 libayatana-appindicator gst-plugins-base gst-plugins-good gst-libav`):

```bash
sudo apt install libwebkit2gtk-4.1-dev libayatana-appindicator3-dev librsvg2-dev \
  gstreamer1.0-plugins-base gstreamer1.0-plugins-good gstreamer1.0-libav
npm install
npx @tauri-apps/cli@2 build --bundles appimage   # or: deb, rpm
```

`src-tauri/tauri.conf.json` sets `bundle.linux.appimage.bundleMediaFramework`, so the AppImage carries the GStreamer plugins
installed on the build machine (install them **before** building). Without that flag the AppImage points GStreamer at a plugin
folder that does not exist and nothing can play. The `.deb` / `.rpm` packages instead declare the plugins as dependencies.

### Releasing (maintainers)

Pushing a version tag builds the Windows installer, the portable exe and the Stream Deck plugin on GitHub Actions and publishes
them to a GitHub Release (with generated notes, `latest.yml` for auto-update and `SHA256SUMS.txt`).

```powershell
# 1. bump "version" in package.json and "Version" (x.y.z.0) in the Stream Deck manifest.json, commit and push to main
# 2. then either:
npm run release
# or, by hand:
git tag v1.0.0 && git push origin v1.0.0
```

The workflow ([`.github/workflows/release.yml`](.github/workflows/release.yml)) refuses to run when the tag does not match
`package.json`. Optional code signing: add the repository secrets `CSC_LINK` (base64 `.pfx` or URL) and `CSC_KEY_PASSWORD`.

## Keyboard and Stream Deck shortcuts

### Global hotkeys

Off by default (enable the **Global Hotkeys** plugin in Settings, Keyboard Shortcuts). They work everywhere, even minimized or
inside a game. Click a shortcut in Settings to record a different one.

| Action | Default |
| --- | --- |
| Play / Pause | `Ctrl+Alt+Space` |
| Next track | `Ctrl+Alt+Right` |
| Previous track | `Ctrl+Alt+Left` |
| Volume up (+5 %) | `Ctrl+Alt+Up` |
| Volume down (-5 %) | `Ctrl+Alt+Down` |
| Mute / Unmute | `Ctrl+Alt+End` |
| Like current song | `Ctrl+Alt+L` |
| Dislike current song | `Ctrl+Alt+D` |
| Toggle mini player | `Ctrl+Alt+M` |
| Show / Hide main window | `Ctrl+Alt+Y` |
| Open command palette | `Ctrl+Alt+K` |

### In-app keys

These work while the window has focus (never while you type in a text field) and can be rebound.

| Action | Default |
| --- | --- |
| Play / Pause | `Space` |
| Seek back / forward 10 s | `Shift+Left` / `Shift+Right` |
| Mute / Unmute | `M` |
| Focus the search box | `F` |
| Equalizer panel | `E` |
| Lyrics panel | `L` |
| Full-screen lyrics theater | `F11` |
| Sleep timer panel, next / previous track | unbound (set your own) |

Fixed keys: `Ctrl+K` command palette, `Alt+Left` / `Alt+Right` back / forward, `F5` or `Ctrl+R` reload, `F12` developer tools,
`Esc` closes a panel.

### Stream Deck

1. `npm run build:plugin`, or download the `.streamDeckPlugin` from a [GitHub Release](https://github.com/Kyszi/YTM/releases/latest).
2. Double-click `com.ytmdesktop.streamdeck.streamDeckPlugin`; the Elgato Stream Deck app (7.1+) installs it.
3. Drag actions from the **YTM Desktop** category onto your keys and dials.
4. **Connect, no token to copy.** Start YTM Desktop and the plugin asks to pair by itself: a panel appears in the app with a 4-digit
   code, press **Allow**. Or use Settings, Devices & Integrations, **Connect Stream Deck**, or press **Pair with YTM Desktop** in a
   key's settings. The plugin stores the token protected with Windows encryption (DPAPI).

| Action | Key / dial behavior |
| --- | --- |
| Play / Pause | Album art with the title and artist and a pause badge while paused |
| Next / Previous | Skip; previous restarts the track if it is already playing |
| Like / Dislike | The thumb lights up to match the current track |
| Shuffle / Repeat | Shows shuffle on/off and the repeat mode (off, all, one) |
| Volume Up / Down | Press for a step (configurable), hold to repeat; shows the current % |
| Mute / Unmute | Turns into a red speaker while muted |
| Dial (Stream Deck+) | Rotate = volume or scrub; press = mute or play/pause; tap the strip = play/pause |
| Play Playlist | Pick one of your library playlists in the key's settings |
| Equalizer Preset | Applies a preset, lit while active |
| Sleep Timer | Starts the chosen duration, shows the countdown, press again to cancel |
| Mini Player | Shows / hides the mini player |
| Lyrics | Opens / closes the live lyrics view |

API reference: [docs/API.md](docs/API.md). Security review: [docs/SECURITY_AUDIT.md](docs/SECURITY_AUDIT.md).

## Plugins

Every plugin has its own toggle and settings.

| Plugin | What it does | Default |
| --- | --- | --- |
| **Stream Deck** | One-click pairing, live connected badge, regenerate token, local REST + WebSocket API on 127.0.0.1 | on |
| **Other Devices (phone)** | Shows what you last played on another device in the player-bar chip, with one click to continue it here | on |
| **System Tray** | Minimize/close to tray, tray controls | on |
| **Mini-Player** | Always-on-top compact bar or album-art card | on |
| **Appearance & Themes** | Themes, Dynamic Album Ambient, backgrounds, blur/dim/glass, custom CSS | on |
| **Live Lyrics (Better Lyrics)** | Synced lyrics (LRCLIB, then YouTube's own), cached locally, offsets per song, side panel, cinema mode | on |
| **Player Bar Enhancements** | Quick buttons, audio quality badge, "Playing on this PC" pill | on |
| **Sound & Playback** | Loudness normalizer, fades, playback speed (everything off until you use it) | on |
| **In-app Shortcuts** | Keys that work while the window has focus | on |
| **Playback Polish** | No "Are you still listening?", resume last song, multi-monitor-safe window position | on |
| **Sleep Timer** | Countdown or end of track with a fade-out, then pause / minimize / quit | on |
| **Global Hotkeys** | Eleven system-wide shortcuts with conflict detection | off |
| **Equalizer & Volume Booster** | 10-band EQ, presets, bass boost, limited booster | off |
| **SponsorBlock** | Skips non-music sections, optionally intros, outros and sponsors | off |
| **Track Change Notifications** | Native Windows toast with cover art | off |
| **Scrobbling** | ListenBrainz and Last.fm; keys stay local and out of backups | off |
| **Discord Rich Presence** | Track, artist, cover and progress on Discord (needs your own free Application ID) | off |

**Known limits:** Windows toasts from Electron cannot carry skip / like buttons. Smooth transitions fade each song out and in; a
true overlapping crossfade is not possible on YouTube Music's single player. The local API stays loopback-only (no phone remote).
YouTube Music has no live "playing on another device" signal, so *Other Devices* reads your listening history instead
(about one small request every 30 s, and none while playing, minimized or in the tray).

**Privacy:** lyrics lookups send the track title/artist to `lrclib.net`; Discord presence, scrobbling and SponsorBlock only run if
you enable them and only send what they need; update checks contact GitHub. Nothing else leaves your PC.

## Project layout

```
src/
  shared/       types, IPC names, volume math, theme catalog, shortcuts, fuzzy search
  main/         bootstrap, windows, session hardening, settings, providers, security validators, commands, updater
  preload/      shell.ts (UI bridge), ytm-relay.ts + inject/* (in-page player bridge, UA patch)
  plugins/      stream-deck-api, tray, mini-player, appearance, lyrics, equalizer, sleep-timer, discord, ...
  renderer/     React + Tailwind: titlebar, settings, lyrics view, palette, mini-player
stream-deck-plugin/   @elgato/streamdeck plugin (TypeScript, bundled with esbuild)
tests/                Vitest suites
docs/                 API reference, security audit, screenshots
```

**Writing a plugin:** add `src/plugins/<name>/index.ts` exporting a `PluginDefinition` (`id`, `defaults`, `fields`, `start(ctx)`),
then list it in `src/plugins/registry.ts`. `fields` generates the settings UI; `start` returns a disposer; `ctx.registerCommands`
adds palette entries.

## Troubleshooting

- **Sign-in:** use *Sign in* on the YouTube Music page or in Settings, Account. The window automatically retries with a second browser identity if Google rejects the first, and if Google still refuses it (for example
  a company-managed account), open Settings, Account, *Advanced: import cookies instead* and paste a request copied as cURL from
  DevTools on music.youtube.com. *Sign out / switch account* clears the login and reloads YouTube Music.
- **Port 26538 in use:** change it in Settings, Devices & Integrations, Stream Deck, then pair the plugin again.
- **Media keys do nothing or fire twice:** Settings, Keyboard Shortcuts, Tray, Window & Startup, Media keys: switch between Native
  (SMTC) and Global shortcuts, then restart.
- **Linux: "This video format is not supported" / `NaN:NaN`:** GStreamer cannot find a decoder. Install the base and good
  plugin sets (Arch: `gst-plugins-base gst-plugins-good gst-libav`; Debian/Ubuntu: `gstreamer1.0-plugins-base
  gstreamer1.0-plugins-good gstreamer1.0-libav`) and use an AppImage built with `bundleMediaFramework` (see *Linux* above).
  Check with `gst-inspect-1.0 matroskademux opusdec qtdemux`.
- **Linux: the app closes right after starting:** if you run the binary outside the AppImage it needs the tray library:
  install `libayatana-appindicator` (Debian/Ubuntu: `libayatana-appindicator3-1`).
- **Debugging the YouTube view:** `F12` in the main window.
- **Data location:** `%APPDATA%\YTM Desktop` (settings, window state, last played, lyrics cache, backgrounds).

## License

MIT, see [LICENSE](LICENSE). The Stream Deck property-inspector library in `stream-deck-plugin/**/ui/vendor` is Elgato's
`sdpi-components` (MIT / BSD-3-Clause for Lit), see the notice in that folder.
