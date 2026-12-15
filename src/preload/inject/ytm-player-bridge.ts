/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * YouTube Music player bridge.
 *
 * IMPORTANT: this function is serialized with `.toString()` and executed in the
 * page's MAIN world (where `movie_player` and the real <video> live). It must
 * therefore be fully self-contained: no imports, no references to outer scope.
 *
 * Design goals
 *  - Drive the real player via `movie_player` / <video>, never via fragile
 *    player-bar coordinates.
 *  - Every DOM interaction has an ordered list of selector fallbacks, so a YTM
 *    markup change degrades one feature instead of breaking everything.
 *  - Push state immediately on media events (document-level capture listeners) and
 *    player-bar mutations. There is no polling timer at all.
 *  - Volume is ALWAYS an integer 0..100 (movie_player's native scale).
 */
export function playerBridge(): void {
  const w = window as any
  if (w.__ytmd) return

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

  const STATE_EVENT = '__ytmd:state'

  // ---------------------------------------------------------------- selectors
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
  }

  const q = (selectors: string[]): Element | null => {
    for (const s of selectors) {
      try {
        const el = document.querySelector(s)
        if (el) return el
      } catch {
        /* invalid selector in this browser, try next */
      }
    }
    return null
  }

  const clickFirst = (selectors: string[]): boolean => {
    const el = q(selectors) as HTMLElement | null
    if (!el) return false
    el.click()
    return true
  }

  // ------------------------------------------------------------------- helpers
  const clamp = (n: unknown): number => {
    const v = Number(n)
    if (!Number.isFinite(v)) return 0
    return Math.min(100, Math.max(0, Math.round(v)))
  }

  const getPlayer = (): any => {
    const p = document.getElementById('movie_player') as any
    return p && typeof p.getVolume === 'function' ? p : null
  }
  const getVideo = (): HTMLVideoElement | null =>
    (document.querySelector('video.html5-main-video') as HTMLVideoElement | null) ||
    (document.querySelector('video') as HTMLVideoElement | null)

  let lastAudible = 50

  const readVolume = (): number => {
    const p = getPlayer()
    try {
      if (p) return clamp(p.getVolume())
    } catch {
      /* fall through */
    }
    const slider = q(SEL.slider) as any
    if (slider && typeof slider.value === 'number') return clamp(slider.value)
    const v = getVideo()
    return v ? clamp(v.volume * 100) : 0
  }

  const readMuted = (): boolean => {
    const p = getPlayer()
    try {
      if (p && typeof p.isMuted === 'function') return !!p.isMuted()
    } catch {
      /* fall through */
    }
    const v = getVideo()
    return v ? !!v.muted : false
  }

  const upscaleArtwork = (url: string): string => {
    if (!url) return ''
    // lh3.googleusercontent.com thumbnails end with =w60-h60-l90-rj or =s60
    return url.replace(/=(?:w\d+-h\d+|s\d+)[^?]*$/, '=w544-h544-l90-rj')
  }

  const pickArtwork = (md: any): string => {
    try {
      const list: { src: string; sizes?: string }[] = md && md.artwork ? Array.from(md.artwork) : []
      let best = ''
      let bestSize = -1
      for (const a of list) {
        const m = /(\d+)x(\d+)/.exec(a.sizes || '')
        const size = m ? parseInt(m[1], 10) : 0
        if (size >= bestSize) {
          bestSize = size
          best = a.src
        }
      }
      if (best) return upscaleArtwork(best)
    } catch {
      /* ignore */
    }
    const img = q(SEL.art) as HTMLImageElement | null
    const src = img ? img.getAttribute('src') || '' : ''
    return /^https?:/.test(src) ? upscaleArtwork(src) : ''
  }

  const textOf = (el: Element | null): string => (el ? (el.textContent || '').replace(/\s+/g, ' ').trim() : '')

  const readLike = (): 'LIKE' | 'DISLIKE' | 'INDIFFERENT' | 'UNKNOWN' => {
    const r = q(SEL.likeRenderer)
    const status = r ? r.getAttribute('like-status') : null
    if (status === 'LIKE' || status === 'DISLIKE' || status === 'INDIFFERENT') return status
    const likeBtn = q(SEL.likeButton)
    const dislikeBtn = q(SEL.dislikeButton)
    if (likeBtn && likeBtn.getAttribute('aria-pressed') === 'true') return 'LIKE'
    if (dislikeBtn && dislikeBtn.getAttribute('aria-pressed') === 'true') return 'DISLIKE'
    if (likeBtn || dislikeBtn) return 'INDIFFERENT'
    return 'UNKNOWN'
  }

  // The player bar carries the queue modes as attributes: `shuffle-on` (present when on) and `repeat-mode` (NONE | ALL | ONE).
  const readShuffle = (): boolean => {
    const bar = document.querySelector('ytmusic-player-bar, ytmusic-miniplayer')
    return !!bar && bar.hasAttribute('shuffle-on')
  }
  const readRepeat = (): 'NONE' | 'ALL' | 'ONE' => {
    const bar = document.querySelector('ytmusic-player-bar, ytmusic-miniplayer')
    const mode = bar ? bar.getAttribute('repeat-mode') : null
    return mode === 'ALL' || mode === 'ONE' ? mode : 'NONE'
  }

  const snapshot = () => {
    const p = getPlayer()
    const v = getVideo()
    let vd: any = {}
    try {
      vd = (p && p.getVideoData && p.getVideoData()) || {}
    } catch {
      vd = {}
    }
    let md: any = null
    try {
      md = navigator.mediaSession ? navigator.mediaSession.metadata : null
    } catch {
      md = null
    }

    const title = (md && md.title) || vd.title || textOf(q(SEL.title))
    const bylineParts = textOf(q(SEL.byline))
      .split('•')
      .map((s) => s.trim())
      .filter(Boolean)
    const artist = (md && md.artist) || vd.author || bylineParts[0] || ''
    const album = (md && md.album) || (bylineParts.length >= 3 ? bylineParts[1] : '') || ''

    const duration = v && Number.isFinite(v.duration) ? v.duration : 0
    const isPlaying = !!v && !v.paused && !v.ended

    const hasTrack = !!(vd.video_id || title)
    // YouTube marks the player while an ad is showing.
    const isAd = !!(p && p.classList && (p.classList.contains('ad-showing') || p.classList.contains('ad-interrupting')))

    return {
      hasTrack,
      isAd,
      videoId: vd.video_id || '',
      title: title || '',
      artist: artist || '',
      album: album || '',
      artworkUrl: hasTrack ? pickArtwork(md) : '',
      duration: Math.round(duration),
      // 0.1 s resolution: needed for line-accurate synced lyrics
      currentTime: Math.round((v ? v.currentTime || 0 : 0) * 10) / 10,
      isPlaying,
      volume: readVolume(),
      isMuted: readMuted(),
      likeState: hasTrack ? readLike() : 'UNKNOWN',
      shuffle: readShuffle(),
      repeat: readRepeat()
    }
  }

  // ------------------------------------------------------------------- emit
  let lastJson = ''
  let lastFullAt = 0
  let lastProgress = -1
  const emit = (force?: boolean): void => {
    let snap
    try {
      snap = snapshot()
    } catch {
      return
    }
    lastFullAt = performance.now()
    lastProgress = snap.currentTime
    if (snap.volume > 0) lastAudible = snap.volume
    const json = JSON.stringify(snap)
    if (!force && json === lastJson) return
    lastJson = json
    window.dispatchEvent(new CustomEvent(STATE_EVENT, { detail: json }))
  }

  // Position-only push for timeupdate: a full snapshot (player API, mediaSession, DOM reads, JSON compare) twice a second
  // just to move the clock is wasted work, so only {t} is sent. A full snapshot still goes out at least every 5 s while
  // playing, as a safety net for anything that changes without a media event or a player-bar mutation.
  const emitProgress = (): void => {
    if (performance.now() - lastFullAt >= 5000) return emit()
    const v = getVideo()
    const t = Math.round((v ? v.currentTime || 0 : 0) * 10) / 10
    if (t === lastProgress) return
    lastProgress = t
    window.dispatchEvent(new CustomEvent(STATE_EVENT, { detail: JSON.stringify({ t }) }))
  }

  const lateRefresh = (): void => {
    // Metadata (mediaSession, like-status) settles slightly after media events.
    setTimeout(() => emit(), 250)
    setTimeout(() => emit(), 1200)
  }

  // ------------------------------------------------------------------ hooks
  // Media events do not bubble, but a capturing listener on the document receives them for whichever <video> the page
  // is using right now, including one that YouTube Music replaces later. Nothing has to poll for a new element.
  const MEDIA_EVENTS = [
    'play',
    'pause',
    'playing',
    'ended',
    'volumechange',
    'loadedmetadata',
    'durationchange',
    'emptied',
    'seeked',
    'timeupdate'
  ]
  // `timeupdate` fires ~4x a second; the position is extrapolated by the UI between pushes, so 2 per second is
  // enough at normal speed (kept at 4 when the speed is not 1x, where extrapolation at 1x would drift).
  let lastTimeUpdate = 0
  const onMediaEvent = (e: Event): void => {
    const v = e.target as HTMLVideoElement | null
    if (!v || v.tagName !== 'VIDEO') return
    const name = e.type
    if (name === 'timeupdate') {
      const now = performance.now()
      if (now - lastTimeUpdate < (v.playbackRate === 1 ? 480 : 230)) return
      lastTimeUpdate = now
      return emitProgress()
    }
    emit()
    if (name === 'loadedmetadata' || name === 'emptied' || name === 'durationchange') lateRefresh()
  }
  for (const name of MEDIA_EVENTS) document.addEventListener(name, onMediaEvent, true)

  // The player bar is observed (for like-status / title changes) once it exists. Until it does, ONE observer waits for
  // it and then disconnects itself; a later page transition re-checks, in case the bar element was replaced.
  let observedBar: Element | null = null
  let barObserver: MutationObserver | null = null
  let waitForBar: MutationObserver | null = null
  let barTimer: any = null

  // While music plays, YouTube Music rewrites the progress slider and the time text several times a second, and the
  // app's own bar additions (status pill, quality badge, quick buttons, volume popup) change too. None of that is
  // something the snapshot reads (the position comes from the <video>'s timeupdate, above), so those mutations must not
  // each cost a full snapshot, a JSON compare and an IPC message.
  const NOISE = '#progress-bar, .time-info, #hover-time-info, #ytmd-status, .ytmd-quality, .ytmd-bar-actions, .ytmd-volpop'
  const isNoise = (r: MutationRecord): boolean => {
    const node = r.target as Node
    const el = node.nodeType === 1 ? (node as Element) : node.parentElement
    try {
      return !!el && !!el.closest(NOISE)
    } catch {
      return false
    }
  }
  const attachBar = (bar: Element): void => {
    observedBar = bar
    if (barObserver) barObserver.disconnect()
    barObserver = new MutationObserver((records) => {
      let relevant = false
      for (const r of records) {
        if (!isNoise(r)) {
          relevant = true
          break
        }
      }
      if (!relevant) return
      clearTimeout(barTimer)
      barTimer = setTimeout(() => emit(), 60)
    })
    barObserver.observe(bar, { attributes: true, characterData: true, childList: true, subtree: true })
    emit()
  }

  const hookBar = (): void => {
    if (observedBar && observedBar.isConnected) return
    const bar = document.querySelector('ytmusic-player-bar, ytmusic-miniplayer')
    if (bar) {
      attachBar(bar)
      return
    }
    if (waitForBar) return
    waitForBar = new MutationObserver(() => {
      const found = document.querySelector('ytmusic-player-bar, ytmusic-miniplayer')
      if (!found) return
      if (waitForBar) waitForBar.disconnect()
      waitForBar = null
      attachBar(found)
    })
    waitForBar.observe(document, { childList: true, subtree: true }) // the preload runs before <html> exists: observe the document itself
  }

  // navigator.mediaSession.metadata has no change event: wrap the setter.
  try {
    const proto: any = (window as any).MediaSession && (window as any).MediaSession.prototype
    const desc = proto && Object.getOwnPropertyDescriptor(proto, 'metadata')
    if (desc && desc.get && desc.set) {
      Object.defineProperty(proto, 'metadata', {
        configurable: true,
        enumerable: desc.enumerable,
        get: desc.get,
        set(this: any, value: any) {
          desc.set!.call(this, value)
          setTimeout(() => emit(), 0)
        }
      })
    }
  } catch {
    /* non-fatal: bar observer + media events still cover it */
  }

  document.addEventListener('yt-navigate-finish', () => {
    hookBar()
    lateRefresh()
  })

  hookBar()
  emit(true)
  lateRefresh()

  // --------------------------------------------------------------- commands
  const setVolume = (value: unknown): void => {
    const vol = clamp(value)
    const p = getPlayer()
    if (p && typeof p.setVolume === 'function') {
      p.setVolume(vol)
    } else {
      const v = getVideo()
      if (v) v.volume = vol / 100
    }
    // Keep the on-screen YTM volume slider in sync with the player.
    const slider = q(SEL.slider) as any
    if (slider && slider.value !== vol) {
      try {
        slider.value = vol
      } catch {
        /* ignore */
      }
    }
    if (vol > 0) {
      lastAudible = vol
      if (readMuted()) setMuted(false)
    }
  }

  const setMuted = (muted: boolean): void => {
    const p = getPlayer()
    if (muted) {
      const cur = readVolume()
      if (cur > 0) lastAudible = cur
      if (p && typeof p.mute === 'function') p.mute()
      else {
        const v = getVideo()
        if (v) v.muted = true
      }
    } else {
      if (p && typeof p.unMute === 'function') p.unMute()
      else {
        const v = getVideo()
        if (v) v.muted = false
      }
      // Never "unmute" into silence: restore the last audible level.
      if (readVolume() === 0) setVolume(lastAudible || 50)
    }
  }

  const play = (): void => {
    const p = getPlayer()
    if (p && typeof p.playVideo === 'function') p.playVideo()
    else {
      const v = getVideo()
      if (v) void v.play()
    }
  }
  const pause = (): void => {
    const p = getPlayer()
    if (p && typeof p.pauseVideo === 'function') p.pauseVideo()
    else {
      const v = getVideo()
      if (v) v.pause()
    }
  }

  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

  const exec = async (cmd: any): Promise<ReturnType<typeof snapshot>> => {
    let settle = 0
    switch (cmd && cmd.type) {
      case 'snapshot':
        break
      case 'play':
        play()
        settle = 40
        break
      case 'pause':
        pause()
        settle = 40
        break
      case 'toggle': {
        const v = getVideo()
        if (v && !v.paused && !v.ended) pause()
        else play()
        settle = 40
        break
      }
      case 'next': {
        if (!clickFirst(SEL.next)) {
          const p = getPlayer()
          if (p && p.nextVideo) p.nextVideo()
        }
        settle = 120
        break
      }
      case 'previous': {
        if (!clickFirst(SEL.previous)) {
          const p = getPlayer()
          if (p && p.previousVideo) p.previousVideo()
        }
        settle = 120
        break
      }
      case 'setVolume':
        setVolume(cmd.volume)
        break
      case 'mute':
        setMuted(true)
        break
      case 'unmute':
        setMuted(false)
        break
      case 'seek': {
        const t = Math.max(0, Number(cmd.time) || 0)
        const p = getPlayer()
        if (p && typeof p.seekTo === 'function') p.seekTo(t, true)
        else {
          const v = getVideo()
          if (v) v.currentTime = t
        }
        settle = 60
        break
      }
      case 'like':
        clickFirst(SEL.likeButton)
        settle = 120
        break
      case 'dislike':
        clickFirst(SEL.dislikeButton)
        settle = 120
        break
      case 'shuffle':
        clickFirst(SEL.shuffle)
        settle = 80
        break
      case 'repeat':
        clickFirst(SEL.repeat)
        settle = 80
        break
      default:
        break
    }
    if (settle) await sleep(settle)
    emit(true)
    return snapshot()
  }

  Object.defineProperty(window, '__ytmd', {
    value: Object.freeze({ exec, snapshot }),
    enumerable: false,
    configurable: true, // re-injectable after SPA/page swaps and in tests
    writable: false
  })
}