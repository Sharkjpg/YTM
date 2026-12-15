/**
 * Stylesheet for the in-page Better Lyrics UI (inserted with webContents.insertCSS, which is exempt from the
 * page's CSP). Everything is scoped under #ytmd-bl / .ytmd-bl-bar-btn so it cannot touch YouTube's own UI.
 */
export const BETTER_LYRICS_CSS = /* css */ `
#ytmd-bl {
  position: fixed; z-index: 3; left: 0; top: 0; width: 0; height: 0;
  overflow: hidden; color: #fff; font-family: Roboto, 'Segoe UI', system-ui, sans-serif;
  visibility: hidden; opacity: 0; pointer-events: none;
  transition: opacity .25s ease, visibility 0s linear .25s;
  --bl-fs: clamp(22px, 2.05vw, 30px);
  --bl-vh: 600px;
}
#ytmd-bl.on { visibility: visible; opacity: 1; transition: opacity .25s ease; }
#ytmd-bl.on.better { pointer-events: auto; }
#ytmd-bl.theater { z-index: 6; --bl-fs: clamp(28px, 3.1vw, 54px); }
#ytmd-bl * { box-sizing: border-box; }

/* ---------- ambient backdrop */
#ytmd-bl .bl-bg { position: absolute; inset: 0; overflow: hidden; background: #0a0a0c; }
/* A 64x36 canvas stretched over the panel: the upscaling is the blur (no filter pass), colour grading is baked in. */
#ytmd-bl .bl-art {
  position: absolute; left: -25%; top: -25%; width: 150%; height: 150%; opacity: 0;
  transition: opacity 1.1s ease; animation: bl-drift 38s ease-in-out infinite alternate; animation-play-state: paused;
}
#ytmd-bl .bl-art.on { opacity: .62; }
#ytmd-bl.theater .bl-art.on { opacity: .85; }
#ytmd-bl .bl-shade { position: absolute; inset: 0; background: linear-gradient(rgba(8,8,10,.50), rgba(8,8,10,.70)); }
#ytmd-bl.on.playing .bl-art { animation-play-state: running; }
@keyframes bl-drift {
  from { transform: scale(1.05) translate3d(0, 0, 0) rotate(0deg); }
  to   { transform: scale(1.22) translate3d(-3%, 2%, 0) rotate(3deg); }
}

/* ---------- theater: cover with a vinyl behind it, animated mesh gradient backdrop */
#ytmd-bl .bl-cover { display: none; }
#ytmd-bl.theater .bl-cover { display: block; position: absolute; left: 5%; top: 50%; transform: translateY(-52%); width: min(32vw, 46vh); z-index: 2; pointer-events: none; }
#ytmd-bl .bl-cover-art {
  position: relative; z-index: 2; width: 100%; aspect-ratio: 1; border-radius: 14px; background-size: cover; background-position: center; background-color: #1a1a1f;
  box-shadow: 0 30px 80px rgba(0,0,0,.6), 0 0 90px -10px var(--ytm-glow, rgba(255,255,255,.2));
}
#ytmd-bl .bl-vinyl {
  position: absolute; z-index: 1; top: 3%; left: 22%; width: 92%; aspect-ratio: 1; border-radius: 50%;
  background: radial-gradient(circle, var(--ytm-accent, #ff3d5a) 0 9%, #101010 9.5% 15%, transparent 15.5%),
    repeating-radial-gradient(circle, #171717 0 2px, #0a0a0a 3px 4px);
  box-shadow: 0 12px 40px rgba(0,0,0,.55); animation: bl-spin 8s linear infinite; animation-play-state: paused;
}
#ytmd-bl.on.playing .bl-vinyl { animation-play-state: running; }
@keyframes bl-spin { to { transform: rotate(360deg); } }
#ytmd-bl .bl-cover-meta { margin-top: 24px; min-width: 0; }
#ytmd-bl .bl-title { font-size: clamp(20px, 1.8vw, 30px); font-weight: 800; line-height: 1.15; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
#ytmd-bl .bl-artist { margin-top: 4px; font-size: clamp(14px, 1.2vw, 20px); color: rgba(255,255,255,.65); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
#ytmd-bl .bl-mesh {
  display: none; position: absolute; inset: -20%; /* radial gradients are already soft: no blur filter */
  background:
    radial-gradient(40% 40% at 20% 30%, var(--ytm-glow, rgba(255,80,120,.35)), transparent 70%),
    radial-gradient(35% 45% at 82% 18%, color-mix(in srgb, var(--ytm-accent, #ff3d5a) 40%, transparent), transparent 70%),
    radial-gradient(45% 40% at 60% 92%, rgba(80,120,255,.25), transparent 70%);
  animation: bl-mesh 26s ease-in-out infinite alternate; animation-play-state: paused; /* after the shorthand, which resets it */
}
#ytmd-bl.theater .bl-mesh { display: block; }
@keyframes bl-mesh {
  from { transform: translate3d(-3%, -2%, 0) scale(1); }
  to   { transform: translate3d(3%, 3%, 0) scale(1.15); }
}
#ytmd-bl.on.playing .bl-mesh { animation-play-state: running; }

/* ---------- header (panel: just the source line; theater: source + close) */
#ytmd-bl .bl-head { position: absolute; left: 0; right: 0; top: 0; z-index: 3; display: flex; align-items: flex-start; gap: 12px; padding: 12px 24px 0; pointer-events: none; }
#ytmd-bl .bl-head-text { min-width: 0; flex: 1; }
#ytmd-bl .bl-sub { font-size: 11px; letter-spacing: .04em; text-transform: uppercase; color: rgba(255,255,255,.5); }
#ytmd-bl .bl-close { display: none; pointer-events: auto; font-size: 26px; line-height: 1; }
#ytmd-bl.theater .bl-head { padding: 20px 40px 0; }

/* ---------- scrolling lyrics (translateY on one layer = GPU scrolling) */
#ytmd-bl .bl-scroll {
  position: absolute; inset: 0; overflow: hidden;
  -webkit-mask-image: linear-gradient(transparent 0, #000 12%, #000 82%, transparent 100%);
  mask-image: linear-gradient(transparent 0, #000 12%, #000 82%, transparent 100%);
}
#ytmd-bl .bl-inner {
  position: relative; padding: calc(var(--bl-vh) * .46) 7% calc(var(--bl-vh) * .54) 24px;
  will-change: transform; transform: translate3d(0, 0, 0);
}
#ytmd-bl.theater .bl-scroll { left: 40%; }
#ytmd-bl.theater .bl-inner { max-width: 920px; padding-left: 24px; padding-right: 6%; }
#ytmd-bl.is-plain .bl-inner { padding-top: 56px; padding-bottom: 110px; }
#ytmd-bl .bl-message { text-align: center; color: rgba(255,255,255,.6); font-size: 16px; padding: 0 24px; }

#ytmd-bl .bl-line {
  margin: .42em 0; font-size: calc(var(--bl-fs) * var(--bl-scale, 1)); font-weight: 700; line-height: 1.22; letter-spacing: -.01em;
  transform-origin: left center; opacity: .35; cursor: pointer;
  transition: opacity .45s ease, transform .5s cubic-bezier(.2,.8,.2,1);
  overflow-wrap: anywhere;
}
#ytmd-bl .bl-line:dir(rtl) { transform-origin: right center; }
#ytmd-bl .bl-line.near { opacity: .42; }
/* Per-line blur (one filter layer per line) only when a strong blur was chosen in the lyrics settings. */
#ytmd-bl.blur-lines .bl-line { filter: blur(var(--bl-blur, 1.4px)); transition: opacity .45s ease, transform .5s cubic-bezier(.2,.8,.2,1), filter .45s ease; }
#ytmd-bl.blur-lines .bl-line.near { filter: blur(calc(var(--bl-blur, 1.4px) * .45)); }
#ytmd-bl.blur-lines .bl-line:hover, #ytmd-bl.blur-lines .bl-line.active { filter: none; }
#ytmd-bl .bl-line:hover { opacity: .75; }
#ytmd-bl .bl-line.active { opacity: 1; transform: scale(1.05); }
#ytmd-bl .bl-line.active.rest { opacity: .55; }
#ytmd-bl .bl-line.past { opacity: .3; }
#ytmd-bl.is-plain .bl-line { opacity: .88; filter: none; cursor: default; transform: none; }
#ytmd-bl .bl-words { white-space: pre-wrap; }
#ytmd-bl .bl-w { color: #fff; }

/* word-by-word fill: --p runs -12..112 so the soft edge starts and ends outside the word */
#ytmd-bl .bl-line.active .bl-w {
  color: transparent; -webkit-background-clip: text; background-clip: text;
  background-image: linear-gradient(90deg, #ffffff calc(var(--p, -12) * 1%), rgba(255,255,255,.4) calc(var(--p, -12) * 1% + 12%));
}
#ytmd-bl .bl-line.active:dir(rtl) .bl-w {
  background-image: linear-gradient(270deg, #ffffff calc(var(--p, -12) * 1%), rgba(255,255,255,.4) calc(var(--p, -12) * 1% + 12%));
}

/* "word animation" off: highlight the whole active line at once */
#ytmd-bl.no-words .bl-line.active .bl-w { color: #fff; background-image: none; }

/* instrumental gap */
#ytmd-bl .bl-line.gap { min-height: 1em; }
#ytmd-bl .bl-dots { display: inline-flex; gap: .28em; align-items: center; height: 1em; }
#ytmd-bl .bl-dot { width: .32em; height: .32em; border-radius: 50%; background: #fff; opacity: .6; }
#ytmd-bl .bl-line.active .bl-dot { animation: bl-pulse 1.4s ease-in-out infinite; }
#ytmd-bl .bl-line.active .bl-dot:nth-child(2) { animation-delay: .2s; }
#ytmd-bl .bl-line.active .bl-dot:nth-child(3) { animation-delay: .4s; }
@keyframes bl-pulse { 0%, 100% { transform: scale(.7); opacity: .4; } 50% { transform: scale(1.15); opacity: 1; } }

/* ---------- controls */
#ytmd-bl .bl-btn {
  all: unset; box-sizing: border-box; cursor: pointer; display: inline-grid; place-items: center;
  min-width: 30px; height: 30px; padding: 0 10px; border-radius: 999px; font: 600 13px/1 Roboto, 'Segoe UI', sans-serif;
  color: #fff; transition: background .15s ease, color .15s ease;
}
#ytmd-bl .bl-btn.bl-close { display: none; width: 36px; height: 36px; padding: 0; font-size: 26px; font-weight: 400; pointer-events: auto; }
#ytmd-bl.theater .bl-btn.bl-close { display: inline-grid; }
#ytmd-bl .bl-btn:hover { background: rgba(255,255,255,.16); }
#ytmd-bl .bl-btn:focus-visible { outline: 2px solid rgba(255,255,255,.8); outline-offset: 1px; }
#ytmd-bl .bl-pill {
  position: absolute; right: 16px; bottom: 16px; z-index: 4; display: flex; align-items: center; gap: 2px; padding: 4px;
  border-radius: 999px; background: rgba(28,28,32,.86); border: 1px solid rgba(255,255,255,.14);
  box-shadow: 0 6px 24px rgba(0,0,0,.35); pointer-events: auto;
}
#ytmd-bl .bl-grp { display: inline-flex; align-items: center; }
#ytmd-bl .bl-readout { min-width: 52px; font-variant-numeric: tabular-nums; color: rgba(255,255,255,.75); }
#ytmd-bl .bl-readout.changed { color: #fff; }
#ytmd-bl .bl-sep { width: 1px; height: 16px; margin: 0 4px; background: rgba(255,255,255,.18); }
#ytmd-bl .bl-toggle { padding: 0; gap: 0; display: inline-flex; background: rgba(255,255,255,.08); }
#ytmd-bl .bl-opt { padding: 0 11px; height: 30px; display: inline-grid; place-items: center; border-radius: 999px; color: rgba(255,255,255,.65); transition: background .2s ease, color .2s ease; }
#ytmd-bl.better .bl-opt-better, #ytmd-bl.native .bl-opt-native { background: #fff; color: #111; }
#ytmd-bl .bl-theater svg { display: block; }
#ytmd-bl.theater .bl-theater { background: rgba(255,255,255,.18); }

#ytmd-bl .bl-resume {
  all: unset; box-sizing: border-box; position: absolute; left: 50%; bottom: 20px; z-index: 4; cursor: pointer;
  transform: translate(-50%, 12px); opacity: 0; pointer-events: none; padding: 8px 16px; border-radius: 999px;
  font: 600 13px/1 Roboto, 'Segoe UI', sans-serif; color: #fff; background: rgba(28,28,32,.88); border: 1px solid rgba(255,255,255,.18);
  transition: opacity .2s ease, transform .2s ease;
}
#ytmd-bl .bl-resume.show { opacity: 1; transform: translate(-50%, 0); pointer-events: auto; }
#ytmd-bl .bl-resume:hover { background: rgba(60,60,66,.7); }

/* ---------- native mode: hand the tab back to YouTube Music, keep only the switch */
#ytmd-bl.native { pointer-events: none; background: transparent; }
#ytmd-bl.native .bl-bg, #ytmd-bl.native .bl-scroll, #ytmd-bl.native .bl-head, #ytmd-bl.native .bl-resume,
#ytmd-bl.native .bl-grp, #ytmd-bl.native .bl-sep { display: none; }
#ytmd-bl.native .bl-pill { pointer-events: auto; }

/* ---------- LYRICS tab YouTube disabled although we have lyrics: make it usable and let the underline follow it */
tp-yt-paper-tab[ytmd-bl-ready] { pointer-events: auto !important; cursor: pointer; }
tp-yt-paper-tab[ytmd-bl-ready] .tab-content { color: rgba(255,255,255,.7) !important; }
tp-yt-paper-tabs.ytmd-bl-virtual tp-yt-paper-tab[ytmd-bl-ready] .tab-content { color: #fff !important; }
tp-yt-paper-tabs.ytmd-bl-virtual tp-yt-paper-tab.iron-selected .tab-content { color: rgba(255,255,255,.7) !important; }
tp-yt-paper-tabs.ytmd-bl-virtual #selectionBar { transform: translateX(var(--bl-tx, 0%)) scaleX(var(--bl-sx, .25)) !important; }

/* ---------- player bar button */
.ytmd-bl-bar-btn {
  all: unset; box-sizing: border-box; cursor: pointer; width: 40px; height: 40px; display: inline-grid; place-items: center;
  border-radius: 50%; color: var(--yt-spec-text-secondary, #aaa); transition: background .15s ease, color .15s ease;
}
.ytmd-bl-bar-btn:hover { background: rgba(255,255,255,.1); color: #fff; }
.ytmd-bl-bar-btn.active { color: #fff; background: rgba(255,255,255,.16); }
.ytmd-bl-bar-btn:focus-visible { outline: 2px solid #fff; }

/* Window hidden or minimized (the page script sets .win-hidden): every animation of this view stops. */
#ytmd-bl.win-hidden, #ytmd-bl.win-hidden * { animation-play-state: paused !important; }

@media (prefers-reduced-motion: reduce) {
  #ytmd-bl .bl-art, #ytmd-bl .bl-mesh, #ytmd-bl .bl-vinyl { animation: none; }
  #ytmd-bl .bl-line, #ytmd-bl .bl-line.active .bl-dot { transition: none; animation: none; }
}
`
