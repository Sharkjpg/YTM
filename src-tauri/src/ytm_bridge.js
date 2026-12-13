(function () {
  if (window.__ytmdBridgeLoaded) return;
  window.__ytmdBridgeLoaded = true;

  // Delegate to the native arrow so page state, history and animations stay in sync.
  document.addEventListener('click', (event) => {
    if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return
    for (const node of event.composedPath()) {
      if (!(node instanceof Element)) continue
      if (node.localName === 'ytmusic-player-bar') {
        const arrow = node.querySelector('.toggle-player-page-button button, button.toggle-player-page-button')
        if (!(arrow instanceof HTMLButtonElement) || arrow.disabled) return
        event.preventDefault()
        event.stopImmediatePropagation()
        arrow.click()
        return
      }
      if (node.matches('button, a[href], input, select, textarea, [role="button"], [role="slider"], [role="menuitem"], yt-icon-button, tp-yt-paper-icon-button, tp-yt-paper-slider, ytmusic-menu-renderer, ytmusic-like-button-renderer, ytmusic-play-pause-button-renderer, .next-button, .previous-button, .toggle-player-page-button, #progress-bar, #volume-slider, #expand-volume-slider, #ytmd-status.elsewhere')) return
    }
  }, true)

  const post = (kind, payload) => {
    try {
      const body = JSON.stringify({ kind, payload });
      if (window.chrome && window.chrome.webview) {
        window.chrome.webview.postMessage(body); // Windows (WebView2)
      } else if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.ytmd) {
        window.webkit.messageHandlers.ytmd.postMessage(body); // Linux (WebKitGTK)
      }
    } catch (_) {}
  };

  const SEL = {
    next: [
      'ytmusic-player-bar .next-button',
      'ytmusic-player-bar tp-yt-paper-icon-button.next-button',
      'ytmusic-player-bar [aria-label="Next song"]',
      'ytmusic-player-bar [aria-label="Next"]'
    ],
    previous: [
      'ytmusic-player-bar .previous-button',
      'ytmusic-player-bar tp-yt-paper-icon-button.previous-button',
      'ytmusic-player-bar [aria-label="Previous song"]',
      'ytmusic-player-bar [aria-label="Previous"]'
    ],
    likeRenderer: [
      'ytmusic-player-bar ytmusic-like-button-renderer#like-button-renderer',
      'ytmusic-player-bar ytmusic-like-button-renderer',
      'ytmusic-like-button-renderer'
    ],
    likeButton: [
      'ytmusic-player-bar ytmusic-like-button-renderer #button-shape-like button',
      'ytmusic-player-bar ytmusic-like-button-renderer .like button',
      'ytmusic-player-bar ytmusic-like-button-renderer .like',
      'ytmusic-player-bar [aria-label="Like"]',
      'ytmusic-player-bar [aria-label="Unlike"]'
    ],
    dislikeButton: [
      'ytmusic-player-bar ytmusic-like-button-renderer #button-shape-dislike button',
      'ytmusic-player-bar ytmusic-like-button-renderer .dislike button',
      'ytmusic-player-bar ytmusic-like-button-renderer .dislike',
      'ytmusic-player-bar [aria-label="Dislike"]',
      'ytmusic-player-bar [aria-label="Remove dislike"]'
    ],
    shuffle: [
      'ytmusic-player-bar tp-yt-paper-icon-button.shuffle',
      'ytmusic-player-bar .shuffle',
      'ytmusic-player-bar [aria-label="Shuffle"]'
    ],
    repeat: [
      'ytmusic-player-bar tp-yt-paper-icon-button.repeat',
      'ytmusic-player-bar .repeat',
      'ytmusic-player-bar [aria-label^="Repeat"]'
    ],
    slider: ['ytmusic-player-bar #volume-slider', 'ytmusic-player-bar tp-yt-paper-slider.volume-slider'],
    title: ['ytmusic-player-bar .title', 'ytmusic-miniplayer .ytmusicTrackInfoTitle', 'ytmusic-player-bar yt-formatted-string.title'],
    byline: ['ytmusic-player-bar .byline', 'ytmusic-miniplayer .ytmusicTrackInfoByline', 'ytmusic-player-bar yt-formatted-string.byline'],
    art: ['ytmusic-player-bar img.image', 'ytmusic-miniplayer ytmusic-track-info img', '#song-image img', 'ytmusic-player-bar #thumbnail img']
  };

  const q = (selectors) => {
    for (const s of selectors) {
      try {
        const el = document.querySelector(s);
        if (el) return el;
      } catch (_) {}
    }
    return null;
  };

  const clickFirst = (selectors) => {
    const el = q(selectors);
    if (!el) return false;
    el.click();
    return true;
  };

  const clamp = (n) => {
    const v = Number(n);
    if (!Number.isFinite(v)) return 0;
    return Math.min(100, Math.max(0, Math.round(v)));
  };

  const getPlayer = () => {
    const p = document.getElementById('movie_player');
    return p && typeof p.getVolume === 'function' ? p : null;
  };

  const getVideo = () =>
    document.querySelector('video.html5-main-video') || document.querySelector('video');

  let lastAudible = 50;

  const readVolume = () => {
    const p = getPlayer();
    try {
      if (p) return clamp(p.getVolume());
    } catch (_) {}
    const slider = q(SEL.slider);
    if (slider && typeof slider.value === 'number') return clamp(slider.value);
    const v = getVideo();
    return v ? clamp(v.volume * 100) : 0;
  };

  const readMuted = () => {
    const p = getPlayer();
    try {
      if (p && typeof p.isMuted === 'function') return Boolean(p.isMuted());
    } catch (_) {}
    const v = getVideo();
    return v ? v.muted : false;
  };

  const readLikeState = () => {
    const r = q(SEL.likeRenderer);
    if (r) {
      const s = r.getAttribute('like-status');
      if (s === 'LIKE' || s === 'DISLIKE' || s === 'INDIFFERENT') return s;
    }
    const likeBtn = q(SEL.likeButton);
    if (likeBtn && likeBtn.getAttribute('aria-pressed') === 'true') return 'LIKE';
    const dislikeBtn = q(SEL.dislikeButton);
    if (dislikeBtn && dislikeBtn.getAttribute('aria-pressed') === 'true') return 'DISLIKE';
    return 'UNKNOWN';
  };

  const readShuffle = () => {
    const el = q(SEL.shuffle);
    if (!el) return false;
    return el.getAttribute('aria-pressed') === 'true' || el.hasAttribute('active');
  };

  const readRepeat = () => {
    const el = q(SEL.repeat);
    if (!el) return 'NONE';
    const label = (el.getAttribute('aria-label') || '').toLowerCase();
    if (label.includes('one')) return 'ONE';
    if (label.includes('all') || el.getAttribute('aria-pressed') === 'true') return 'ALL';
    return 'NONE';
  };

  const readSnapshot = () => {
    const p = getPlayer();
    const v = getVideo();
    let videoId = '';
    let title = '';
    let artist = '';
    let album = '';
    let isAd = false;

    try {
      if (p && typeof p.getVideoData === 'function') {
        const d = p.getVideoData() || {};
        videoId = d.video_id || '';
        title = d.title || '';
        artist = d.author || '';
      }
      if (p && typeof p.getPlayerResponse === 'function') {
        const pr = p.getPlayerResponse();
        if (pr && pr.videoDetails) {
          videoId = videoId || pr.videoDetails.videoId || '';
          title = title || pr.videoDetails.title || '';
          artist = artist || pr.videoDetails.author || '';
        }
      }
      if (p && typeof p.getAdState === 'function') {
        isAd = p.getAdState() === 1;
      }
    } catch (_) {}

    const tEl = q(SEL.title);
    if (tEl && tEl.textContent && tEl.textContent.trim()) {
      title = tEl.textContent.trim();
    }
    const bEl = q(SEL.byline);
    if (bEl && bEl.textContent) {
      const parts = bEl.textContent.split('•').map((s) => s.trim()).filter(Boolean);
      if (parts.length >= 1 && !artist) artist = parts[0];
      else if (parts.length >= 1) artist = parts[0];
      if (parts.length >= 2) album = parts[1];
    }

    let artworkUrl = '';
    const artEl = q(SEL.art);
    if ((videoId || title) && artEl?.getAttribute('src')?.trim() && !artEl.src.startsWith('data:')) {
      artworkUrl = artEl.src;
    }

    let duration = 0;
    let currentTime = 0;
    try {
      if (p && typeof p.getDuration === 'function') duration = Number(p.getDuration()) || 0;
      if (p && typeof p.getCurrentTime === 'function') currentTime = Number(p.getCurrentTime()) || 0;
    } catch (_) {}
    if ((!duration || !Number.isFinite(duration)) && v && Number.isFinite(v.duration)) {
      duration = v.duration;
    }
    if ((!currentTime || !Number.isFinite(currentTime)) && v && Number.isFinite(v.currentTime)) {
      currentTime = v.currentTime;
    }

    const isPlaying = v ? !v.paused && !v.ended : false;
    const volume = readVolume();
    if (volume > 0) lastAudible = volume;

    return {
      hasTrack: Boolean(videoId || title),
      isAd,
      videoId,
      title,
      artist,
      album,
      artworkUrl,
      duration: Number.isFinite(duration) ? duration : 0,
      currentTime: Number.isFinite(currentTime) ? currentTime : 0,
      isPlaying,
      volume,
      isMuted: readMuted(),
      likeState: readLikeState(),
      shuffle: readShuffle(),
      repeat: readRepeat()
    };
  };

  let policy = 'foreground';
  let lastSnapshot;
  const pushState = (force) => {
    const snap = readSnapshot();
    if (force || !lastSnapshot || Object.keys(snap).some(key => snap[key] !== lastSnapshot[key])) {
      lastSnapshot = snap;
      post('state', snap);
    }
  };

  const hookedVideos = new WeakSet();
  const hookVideo = () => {
    const v = getVideo();
    if (!v || hookedVideos.has(v)) return;
    hookedVideos.add(v);
    for (const ev of ['play', 'pause', 'ended', 'loadedmetadata', 'durationchange', 'volumechange', 'seeked']) {
      v.addEventListener(ev, () => pushState(true), { passive: true });
    }
    // Lightweight timeupdate throttle (every ~1s)
    let lastTimePush = 0;
    v.addEventListener('timeupdate', () => {
      const now = Date.now();
      if (now - lastTimePush >= 900) {
        lastTimePush = now;
        pushState(false);
      }
    }, { passive: true });
    pushState(true);
  };

  // Observe editing focus
  const checkEditing = () => {
    const el = document.activeElement;
    const isEd = Boolean(
      el &&
        (el.tagName === 'INPUT' ||
          el.tagName === 'TEXTAREA' ||
          el.isContentEditable)
    );
    post('editing', isEd);
  };
  document.addEventListener('focusin', checkEditing, true);
  document.addEventListener('focusout', checkEditing, true);

  // Periodic re-hook & nav check (cheap, 1.5s)
  let lastCanBack = false;
  setInterval(() => {
    hookVideo();
    if (policy !== 'tray-paused' || getVideo()?.paused === false) pushState(false);
    const canBack = window.history.length > 1;
    if (canBack !== lastCanBack) {
      lastCanBack = canBack;
      post('nav', { canGoBack: canBack, canGoForward: false });
    }
  }, 1500);

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      hookVideo();
      pushState(true);
    });
  } else {
    hookVideo();
    pushState(true);
  }

  window.__ytmdExec = (cmd) => {
    const p = getPlayer();
    const v = getVideo();
    if (cmd.videoId && readSnapshot().videoId !== cmd.videoId) return;
    switch (cmd.type) {
      case 'snapshot':
        pushState(true);
        break;
      case 'play':
        if (p && p.playVideo) p.playVideo();
        else if (v) v.play().catch(() => {});
        break;
      case 'pause':
        if (p && p.pauseVideo) p.pauseVideo();
        else if (v) v.pause();
        break;
      case 'toggle':
        if (v && !v.paused) {
          if (p && p.pauseVideo) p.pauseVideo();
          else v.pause();
        } else {
          if (p && p.playVideo) p.playVideo();
          else if (v) v.play().catch(() => {});
        }
        break;
      case 'next':
        clickFirst(SEL.next);
        break;
      case 'previous':
        clickFirst(SEL.previous);
        break;
      case 'setVolume': {
        const vol = clamp(cmd.volume);
        if (p && p.setVolume) {
          if (vol > 0 && p.isMuted && p.isMuted()) p.unMute();
          p.setVolume(vol);
        } else if (v) {
          v.volume = vol / 100;
          if (vol > 0) v.muted = false;
        }
        if (vol > 0) lastAudible = vol;
        break;
      }
      case 'mute':
        if (p && p.mute) p.mute();
        else if (v) v.muted = true;
        break;
      case 'unmute':
        if (p && p.unMute) p.unMute();
        else if (v) v.muted = false;
        if (readVolume() === 0 && p && p.setVolume) p.setVolume(lastAudible || 50);
        break;
      case 'like':
        clickFirst(SEL.likeButton);
        break;
      case 'dislike':
        clickFirst(SEL.dislikeButton);
        break;
      case 'seek':
        if (p && p.seekTo) p.seekTo(Number(cmd.time) || 0, true);
        else if (v) v.currentTime = Number(cmd.time) || 0;
        break;
      case 'shuffle':
        clickFirst(SEL.shuffle);
        break;
      case 'repeat':
        clickFirst(SEL.repeat);
        break;
    }
    setTimeout(() => pushState(true), 60);
  };

  window.__ytmdApplyCss = (id, css) => {
    const elId = 'ytmd-style-' + id;
    let el = document.getElementById(elId);
    if (!css) {
      if (el) el.remove();
      return;
    }
    if (!el) {
      el = document.createElement('style');
      el.id = elId;
      (document.head || document.documentElement).appendChild(el);
    }
    if (el.textContent !== css) el.textContent = css;
  };

  let lowPower = false;
  let videoMode = { lowVideoRam: true, forceAudioOnly: false };

  let appliedQuality;
  const applyVideoOptimizations = () => {
    const p = getPlayer();
    const v = getVideo();
    if (v) {
      v.disablePictureInPicture = true;
    }
    const useTiny = lowPower || videoMode.lowVideoRam;
    const id = lastSnapshot?.videoId;
    const changed = !appliedQuality || appliedQuality.player !== p || appliedQuality.tiny !== useTiny || appliedQuality.id !== id;
    if (p && changed) {
      try {
        if (useTiny) {
          if (typeof p.setPlaybackQualityRange === 'function') p.setPlaybackQualityRange('tiny', 'tiny');
          if (typeof p.setPlaybackQuality === 'function') p.setPlaybackQuality('tiny');
        } else {
          if (typeof p.setPlaybackQualityRange === 'function') p.setPlaybackQualityRange('tiny', 'hd1080');
        }
        if (p.setPlaybackQualityRange || p.setPlaybackQuality) appliedQuality = { player: p, tiny: useTiny, id };
      } catch (_) {}
    }
    if (videoMode.forceAudioOnly) {
      try {
        const av = document.querySelector('ytmusic-av-toggle');
        if (av) {
          const songBtn = av.querySelector('.song-button, [aria-label="Song"]');
          if (songBtn && songBtn.getAttribute('aria-pressed') !== 'true') {
            songBtn.click();
          }
        }
      } catch (_) {}
      window.__ytmdApplyCss('audio-only', '#song-video, ytmusic-player #song-video video { opacity: 0 !important; pointer-events: none !important; }');
    } else {
      window.__ytmdApplyCss('audio-only', '');
    }
  };

  window.__ytmdSetLowPower = (low) => {
    lowPower = Boolean(low);
    applyVideoOptimizations();
  };

  window.__ytmdSetVideoMode = (opts) => {
    if (opts && typeof opts === 'object') {
      videoMode = {
        lowVideoRam: opts.lowVideoRam !== false,
        forceAudioOnly: Boolean(opts.forceAudioOnly)
      };
      applyVideoOptimizations();
    }
  };

  window.__ytmdSetPolicy = (next) => {
    policy = next;
    window.__ytmdSetLowPower(next !== 'foreground');
    if (next === 'foreground') pushState(false);
  };

  setInterval(() => {
    if (policy !== 'tray-paused') applyVideoOptimizations();
  }, 3000);

  // ---- Audio Graph (10-band EQ + Playback Speed + 32-band Visualizer)
  const EQ_FREQS = [32, 64, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
  const EQ_PRESETS = {
    flat: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    bass: [6, 5, 4, 2, 0, 0, 0, 0, 0, 0],
    vocal: [-2, -1, 0, 2, 4, 4, 3, 1, 0, -1],
    electronic: [5, 4, 1, 0, -1, 1, 2, 4, 5, 4],
    rock: [4, 3, 1, -1, -1, 1, 3, 4, 4, 3]
  };
  let audioCtx = null;
  let audioVideo = null;
  let eqFilters = [];
  let analyser = null;
  let unvolume = null;
  let trackGain = null;
  let comp = null;
  let outVolume = null;
  let trackGainDb = 0;
  let vizTimer = null;
  let vizDemand = false;
  let audioConfig = { eqEnabled: false, eqPreset: 'flat', speed: 1.0, vizEnabled: false, normalize: false };

  // YouTube applies its volume slider to the <video>, i.e. BEFORE this graph. `unvolume` cancels it on the way in and
  // `outVolume` re-applies it after all dynamics, so the normalizer never compresses the slider away (keep in sync with
  // src/plugins/audio-graph/inject.ts, where this was measured).
  const applyVolume = () => {
    if (!audioCtx || !unvolume || !outVolume || !audioVideo) return;
    const vol = audioVideo.muted ? 0 : Math.min(1, Math.max(0, Number(audioVideo.volume) || 0));
    const t = audioCtx.currentTime;
    const audible = vol > 0.0005;
    unvolume.gain.cancelScheduledValues(t);
    outVolume.gain.cancelScheduledValues(t);
    unvolume.gain.setValueAtTime(audible ? 1 / vol : 1, t);
    outVolume.gain.setValueAtTime(audible ? vol : 0, t);
  };
  document.addEventListener('volumechange', (e) => { if (e.target === audioVideo) applyVolume(); }, true);

  // Per-track loudness normalization from YouTube's own loudness data (target -11 LKFS, -15..+6 dB), plus a gentle
  // compressor for loud passages. No make-up gain: it would re-level everything and undo the per-track gain.
  const TARGET_LKFS = -11;
  const readTrackLoudness = () => {
    try {
      const p = document.getElementById('movie_player');
      const r = p && typeof p.getPlayerResponse === 'function' ? p.getPlayerResponse() : null;
      const ac = r && r.playerConfig && r.playerConfig.audioConfig;
      if (!ac) return null;
      if (ac.trackAbsoluteLoudnessLkfs !== undefined && Number.isFinite(Number(ac.trackAbsoluteLoudnessLkfs))) return Number(ac.trackAbsoluteLoudnessLkfs);
      if (ac.loudnessDb === undefined || !Number.isFinite(Number(ac.loudnessDb))) return null;
      const ref = ac.loudnessTargetLkfs !== undefined && Number.isFinite(Number(ac.loudnessTargetLkfs)) ? Number(ac.loudnessTargetLkfs) : -7;
      return Number(ac.loudnessDb) + ref;
    } catch (_) {
      return null;
    }
  };
  const applyDynamics = () => {
    const on = !!audioConfig.normalize;
    const lkfs = on ? readTrackLoudness() : null;
    trackGainDb = lkfs === null ? 0 : Math.min(6, Math.max(-15, TARGET_LKFS - lkfs));
    if (!audioCtx || !trackGain || !comp) return;
    try {
      const t = audioCtx.currentTime;
      trackGain.gain.setTargetAtTime(Math.pow(10, trackGainDb / 20), t, 0.05);
      comp.threshold.setTargetAtTime(on ? -16 : 0, t, 0.05);
      comp.knee.setTargetAtTime(on ? 10 : 0, t, 0.05);
      comp.ratio.setTargetAtTime(on ? 2.5 : 1, t, 0.05);
      comp.attack.setTargetAtTime(on ? 0.01 : 0.003, t, 0.05);
      comp.release.setTargetAtTime(on ? 0.3 : 0.25, t, 0.05);
    } catch (_) {}
  };
  for (const name of ['loadedmetadata', 'durationchange', 'playing']) {
    document.addEventListener(name, (e) => { if (e.target instanceof HTMLVideoElement && audioConfig.normalize) applyDynamics(); }, true);
  }

  const ensureAudioGraph = () => {
    const v = getVideo();
    if (!v) return;
    if (audioConfig.speed && v.playbackRate !== audioConfig.speed) {
      v.playbackRate = audioConfig.speed;
    }
    if (!audioConfig.eqEnabled && !audioConfig.normalize && !(vizDemand && audioConfig.vizEnabled)) return;
    if (!audioCtx) {
      try {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) return;
        audioCtx = new AC();
        const src = audioCtx.createMediaElementSource(v);
        audioVideo = v;
        unvolume = audioCtx.createGain();
        src.connect(unvolume);
        let prev = unvolume;
        eqFilters = EQ_FREQS.map((freq) => {
          const f = audioCtx.createBiquadFilter();
          f.type = 'peaking';
          f.frequency.value = freq;
          f.Q.value = 1.4;
          f.gain.value = 0;
          prev.connect(f);
          prev = f;
          return f;
        });
        trackGain = audioCtx.createGain();
        comp = audioCtx.createDynamicsCompressor();
        const limiter = audioCtx.createDynamicsCompressor();
        limiter.threshold.value = -1;
        limiter.knee.value = 0;
        limiter.ratio.value = 20;
        limiter.attack.value = 0.003;
        limiter.release.value = 0.1;
        outVolume = audioCtx.createGain();
        analyser = audioCtx.createAnalyser();
        analyser.fftSize = 128;
        for (const n of [trackGain, comp, limiter, outVolume, analyser]) {
          prev.connect(n);
          prev = n;
        }
        analyser.connect(audioCtx.destination);
        applyVolume();
      } catch (_) {}
    }
    if (audioCtx && audioCtx.state === 'suspended') {
      audioCtx.resume().catch(() => {});
    }
    const gains = audioConfig.eqEnabled ? (EQ_PRESETS[audioConfig.eqPreset] || EQ_PRESETS.flat) : EQ_PRESETS.flat;
    eqFilters.forEach((f, i) => {
      f.gain.value = gains[i] || 0;
    });
    applyDynamics();
  };

  const syncVizLoop = () => {
    const active = vizDemand && audioConfig.vizEnabled && analyser;
    if (active && !vizTimer) {
      const buf = new Uint8Array(analyser.frequencyBinCount);
      const bands = new Array(32);
      vizTimer = setInterval(() => {
        analyser.getByteFrequencyData(buf);
        for (let i = 0; i < bands.length; i++) bands[i] = buf[i * 2] || 0;
        post('viz', bands);
      }, 33);
    } else if (!active && vizTimer) {
      clearInterval(vizTimer);
      vizTimer = null;
    }
  };

  window.__ytmdSetVizDemand = (active) => {
    vizDemand = active;
    if (active) ensureAudioGraph();
    syncVizLoop();
  };

  window.__ytmdAudioStatus = () => ({ hooked: !!audioCtx, normalize: !!audioConfig.normalize, trackGainDb, state: audioCtx ? audioCtx.state : 'none' });

  window.__ytmdSetAudio = (cfg) => {
    if (cfg && typeof cfg === 'object') {
      audioConfig = { ...audioConfig, ...cfg };
      ensureAudioGraph();
      applyDynamics(); // also when nothing needs the graph any more: turning normalization off must reset it
      syncVizLoop();
    }
  };

  // ---- Player-bar add-on buttons (which ones show is decided in Rust: plugins/player_bar.rs)
  const BAR_BUTTONS = {
    lyrics: ['Lyrics', 'M4 4h16v2H4V4zm0 4h10v2H4V8zm0 4h16v2H4v-2zm0 4h10v2H4v-2zm14-1.5V9l4 3-4 2.5z'],
    equalizer: ['Equalizer & sound', 'M3 17v2h6v-2H3zM3 5v2h10V5H3zm10 16v-2h8v-2h-8v-2h-2v6h2zM7 9v2H3v2h4v2h2V9H7zm14 4v-2H11v2h10zm-6-4h2V7h4V5h-4V3h-2v6z'],
    sleepTimer: ['Sleep timer', 'M12.3 3a9 9 0 1 0 8.7 11.4A7 7 0 0 1 12.3 3z'],
    miniPlayer: ['Mini player', 'M19 7H5a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2zm0 10H5V9h14v8zm-6-3h5v-3h-5v3z']
  };
  let barButtons = [];
  const barGroup = document.createElement('div');
  barGroup.className = 'ytmd-bar-actions';
  const renderBar = () => {
    barGroup.textContent = '';
    for (const key of barButtons) {
      const def = BAR_BUTTONS[key];
      if (!def) continue;
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'ytmd-bar-btn';
      b.title = def[0];
      b.setAttribute('aria-label', def[0]);
      const ns = 'http://www.w3.org/2000/svg';
      const svg = document.createElementNS(ns, 'svg');
      svg.setAttribute('viewBox', '0 0 24 24');
      svg.setAttribute('width', '20');
      svg.setAttribute('height', '20');
      svg.setAttribute('aria-hidden', 'true');
      const path = document.createElementNS(ns, 'path');
      path.setAttribute('d', def[1]);
      path.setAttribute('fill', 'currentColor');
      svg.appendChild(path);
      b.appendChild(svg);
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        post('action', key);
      });
      barGroup.appendChild(b);
    }
  };
  const mountBar = () => {
    try {
      const host = document.querySelector('ytmusic-player-bar .right-controls-buttons, ytmusic-miniplayer .ytMusicMiniPlayerRightSection');
      if (barButtons.length && host && barGroup.parentNode !== host) host.insertBefore(barGroup, host.firstChild);
      if (!barButtons.length && barGroup.isConnected) barGroup.remove();
    } catch (_) {}
  };
  window.__ytmdSetBar = (cfg) => {
    barButtons = cfg && Array.isArray(cfg.buttons) ? cfg.buttons.filter((k) => BAR_BUTTONS[k]) : [];
    window.__ytmdApplyCss(
      'player-bar-buttons',
      barButtons.length
        ? '.ytmd-bar-actions{display:inline-flex;align-items:center;gap:2px;margin-right:6px}' +
            '.ytmd-bar-btn{display:grid;place-items:center;width:36px;height:36px;padding:0;border:0;border-radius:50%;background:transparent;color:var(--ytmusic-text-secondary,#aaa);cursor:pointer}' +
            '.ytmd-bar-btn:hover{color:var(--ytmusic-text-primary,#fff);background:rgba(255,255,255,.1)}'
        : ''
    );
    renderBar();
    mountBar();
  };
  setInterval(mountBar, 1500);

  // Dismiss "Video paused. Continue watching?" idle prompts
  setInterval(() => {
    const dlg = document.querySelector('ytmusic-you-there-renderer button, tp-yt-paper-dialog #confirm-button');
    if (dlg) dlg.click();
  }, 4000);
})();
