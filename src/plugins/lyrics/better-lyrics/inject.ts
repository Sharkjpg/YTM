/* eslint-disable @typescript-eslint/no-explicit-any */
import type { LyricLine } from '../../../shared/types'

/** Pure helpers from shared/lyrics.ts that the page script needs (serialized next to the bridge). */
export interface BridgeHelpers {
  findActiveIndex(lines: readonly LyricLine[], time: number): number
  clampOffset(value: number): number
  lyricTime(mediaTime: number, offset: number): number
  formatOffset(value: number): string
  wordProgress(start: number, end: number, t: number): number
  heldTime(hold: { target: number; at: number } | null, reported: number, now: number, playing: boolean): { time: number; held: boolean }
}

/** Data main pushes into the page (see index.ts). */
export interface PageLyrics {
  key: string
  status: string
  source: string
  title: string
  artist: string
  art: string
  offset: number
  lines: LyricLine[]
}

/**
 * In-page half of Better Lyrics. Runs in the YouTube Music page's main world and is serialized with
 * Function#toString, so it must be fully self-contained (everything it needs arrives through `h`).
 * YouTube enforces Trusted Types: the UI is built with DOM APIs only, never innerHTML. Styles come from
 * `better-lyrics/css.ts`, inserted by the plugin with webContents.insertCSS.
 *
 * Time comes straight from the page's <video>, so the view is frame-accurate and needs no IPC. Seeking
 * goes through YTM's own player (`movie_player.seekTo`) with a plain `video.currentTime` fallback.
 */
export function betterLyricsBridge(h: BridgeHelpers): void {
  const w = window as any
  if (w.__ytmdBL && typeof w.__ytmdBL.destroy === 'function') w.__ytmdBL.destroy()

  const doc = document
  const LYRICS_TAB = 'MUSIC_PAGE_TYPE_TRACK_LYRICS'
  // NOTE: keep in sync with PAGE_EVENT_LYRICS in src/shared/constants.ts (tests/better-lyrics.test.ts checks).
  const EVENT = '__ytmd:lyrics'
  const RESUME_AFTER_MS = 8000
  const SEEK_PAD = 0.02
  const STEP = 0.1
  const STEP_BIG = 0.5

  const el = (tag: string, cls?: string, text?: string): any => {
    const node = doc.createElement(tag)
    if (cls) node.className = cls
    if (text !== undefined) node.textContent = text
    return node
  }
  const svg = (path: string): any => {
    const ns = 'http://www.w3.org/2000/svg'
    const s = doc.createElementNS(ns, 'svg')
    s.setAttribute('viewBox', '0 0 24 24')
    s.setAttribute('width', '20')
    s.setAttribute('height', '20')
    s.setAttribute('aria-hidden', 'true')
    const p = doc.createElementNS(ns, 'path')
    p.setAttribute('d', path)
    p.setAttribute('fill', 'currentColor')
    s.appendChild(p)
    return s
  }
  const THEATER_ICON = 'M3 5a2 2 0 0 1 2-2h4v2H5v4H3V5zm16-2a2 2 0 0 1 2 2v4h-2V5h-4V3h4zM3 15h2v4h4v2H5a2 2 0 0 1-2-2v-4zm16 4v-4h2v4a2 2 0 0 1-2 2h-4v-2h4zM8 9h8v2H8V9zm0 4h5v2H8v-2z'
  const BAR_ICON = 'M4 4h16a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zm0 2v12h16V6H4zm3 2h10v2H7V8zm0 3h7v2H7v-2zm0 3h10v2H7v-2z'
  const clamp = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v))
  const emit = (message: Record<string, unknown>): void => {
    try {
      w.dispatchEvent(new CustomEvent(EVENT, { detail: JSON.stringify(message) }))
    } catch {
      /* the page is going away */
    }
  }

  // ------------------------------------------------------------------ state
  let better = true
  let theater = false
  let data: PageLyrics = { key: '', status: 'idle', source: '', title: '', artist: '', art: '', offset: 0, lines: [] }
  let sig = ''
  let rows: any[] = []
  let activeIdx = -2
  let pos = 0
  let target = 0
  let vh = 0
  let following = true // auto-scroll follows the active line
  let manualAt = 0
  let layoutDirty = true
  let snap = true
  let shown = false
  let placed = ''
  let tick = 0
  let lastNow = 0
  let raf = 0
  let nextTimer = 0 // wakes the loop at the next line / word / resume boundary while nothing animates
  let waited = false // the loop is sleeping between two changes of a running timeline (it used to keep spinning)
  let frameDt = 1 / 60 // the last measured frame interval, reused for the first frame after such a sleep
  let destroyed = false
  let hookedVideo: any = null
  let artUrl = ''
  let artActive = 0
  // Appearance / behaviour options pushed from the settings (see setConfig).
  let cfg = { wordAnimation: true, scrollSpeed: 7.5, globalOffset: 0 }
  let video: any = null
  let tabRenderer: any = null
  let appLayout: any = null
  let virtual = false // our view is selected in the side panel although YouTube's LYRICS tab is disabled
  let seekHold: { target: number; at: number } | null = null // a clicked line's media time until the player has actually moved there

  // ------------------------------------------------------------------ DOM
  const root = el('div', 'ytmd-bl better')
  root.id = 'ytmd-bl'
  const bg = el('div', 'bl-bg')
  // The ambient backdrop is a 64x36 canvas that the compositor scales up (bilinear), which IS the blur: no full-screen
  // `filter: blur()` pass, a few KB of texture instead of a ~150%-viewport one, and the colour grading is applied once
  // while painting the thumbnail instead of on every frame.
  const makeArt = (): HTMLCanvasElement => {
    const c = doc.createElement('canvas')
    c.className = 'bl-art'
    c.width = 64
    c.height = 36
    return c
  }
  const art = [makeArt(), makeArt()]
  bg.append(art[0], art[1], el('div', 'bl-mesh'), el('div', 'bl-shade'))

  const scroll = el('div', 'bl-scroll')
  const inner = el('div', 'bl-inner')
  const list = el('div', 'bl-lines')
  const message = el('div', 'bl-message')
  inner.append(message, list)
  scroll.appendChild(inner)

  const head = el('div', 'bl-head')
  const headText = el('div', 'bl-head-text')
  const headSub = el('div', 'bl-sub')
  headText.append(headSub)
  const closeBtn = el('button', 'bl-btn bl-close', '×')
  closeBtn.title = 'Exit theater (Esc)'
  head.append(headText, closeBtn)

  const resume = el('button', 'bl-resume', 'Resume sync')
  resume.type = 'button'

  const pill = el('div', 'bl-pill')
  const offsetGroup = el('div', 'bl-grp bl-offset')
  const minus = el('button', 'bl-btn', '−')
  const readout = el('button', 'bl-btn bl-readout', '0.0s')
  const plus = el('button', 'bl-btn', '+')
  minus.title = 'Lyrics earlier by 0.1s (Shift: 0.5s)'
  plus.title = 'Lyrics later by 0.1s (Shift: 0.5s)'
  readout.title = 'Sync offset for this song. Click to reset.'
  offsetGroup.append(minus, readout, plus)
  const sepA = el('span', 'bl-sep')
  const toggle = el('button', 'bl-btn bl-toggle')
  const optBetter = el('span', 'bl-opt bl-opt-better', 'Better')
  const optNative = el('span', 'bl-opt bl-opt-native', 'Native')
  toggle.append(optBetter, optNative)
  toggle.setAttribute('role', 'switch')
  toggle.title = 'Switch between Better Lyrics and the YouTube Music lyrics'
  const sepB = el('span', 'bl-sep bl-sep-theater')
  const theaterBtn = el('button', 'bl-btn bl-theater')
  theaterBtn.appendChild(svg(THEATER_ICON))
  theaterBtn.title = 'Theater lyrics (Esc to exit)'
  for (const b of [minus, readout, plus, toggle, theaterBtn, closeBtn]) b.type = 'button'
  pill.append(offsetGroup, sepA, toggle, sepB, theaterBtn)

  // Theater layout: big cover with a vinyl peeking out behind it, title and artist underneath.
  const cover = el('div', 'bl-cover')
  const vinyl = el('div', 'bl-vinyl')
  const coverArt = el('div', 'bl-cover-art')
  const coverMeta = el('div', 'bl-cover-meta')
  const coverTitle = el('div', 'bl-title')
  const coverArtist = el('div', 'bl-artist')
  coverMeta.append(coverTitle, coverArtist)
  cover.append(vinyl, coverArt, coverMeta)

  root.append(bg, cover, head, scroll, resume, pill)

  const barButton = el('button', 'ytmd-bl-bar-btn')
  barButton.type = 'button'
  barButton.title = 'Theater lyrics'
  barButton.appendChild(svg(BAR_ICON))

  // ------------------------------------------------------------------ helpers
  const isSynced = (): boolean => data.status === 'synced' && rows.length > 0

  /** Seeks the player and returns the media time it was asked for (clamped into the track). */
  const seek = (seconds: number): number => {
    const length = video && Number.isFinite(video.duration) ? video.duration : 0
    const t = length > 0 ? Math.min(Math.max(0, seconds), Math.max(0, length - 0.25)) : Math.max(0, seconds)
    const player = doc.getElementById('movie_player') as any
    if (player && typeof player.seekTo === 'function') player.seekTo(t, true)
    else if (video) video.currentTime = t
    return t
  }

  const paintBlurred = (cv: HTMLCanvasElement, img: HTMLImageElement): void => {
    try {
      const g = cv.getContext('2d')
      if (!g || !img.naturalWidth || !img.naturalHeight) return
      const imgRatio = img.naturalWidth / img.naturalHeight
      const boxRatio = cv.width / cv.height
      let sw = img.naturalWidth
      let sh = img.naturalHeight
      let sx = 0
      let sy = 0
      if (imgRatio > boxRatio) {
        sw = sh * boxRatio
        sx = (img.naturalWidth - sw) / 2
      } else {
        sh = sw / boxRatio
        sy = (img.naturalHeight - sh) / 2
      }
      g.filter = 'saturate(1.7) brightness(.85)'
      g.drawImage(img, sx, sy, sw, sh, 0, 0, cv.width, cv.height)
    } catch {
      /* a failed paint leaves the dark backdrop; lyrics still work */
    }
  }

  const setArt = (url: string): void => {
    if (url === artUrl) return
    artUrl = url
    if (!url) {
      art.forEach((a: any) => a.classList.remove('on'))
      coverArt.style.backgroundImage = ''
      return
    }
    const next = art[1 - artActive]
    const prev = art[artActive]
    const probe = new Image()
    probe.onload = () => {
      if (artUrl !== url) return
      paintBlurred(next, probe)
      coverArt.style.backgroundImage = 'url("' + url.replace(/["\\\n\r]/g, (c) => encodeURIComponent(c)) + '")'
      next.classList.add('on')
      prev.classList.remove('on')
      artActive = 1 - artActive
    }
    probe.src = url
  }

  const rowClass = (i: number): string => {
    const r = rows[i]
    let c = 'bl-line'
    if (r.blank) c += ' gap'
    if (isSynced()) {
      if (i === activeIdx) c += r.rest ? ' active rest' : ' active'
      else c += i < activeIdx ? ' past' : ' next'
      if (Math.abs(i - activeIdx) === 1) c += ' near'
    }
    return c
  }
  const paintRow = (i: number): void => {
    const r = rows[i]
    const c = rowClass(i)
    if (r.cls !== c) {
      r.cls = c
      r.el.className = c
    }
  }

  const statusText = (): string => {
    switch (data.status) {
      case 'loading':
        return 'Finding lyrics…'
      case 'none':
        return 'No lyrics found for this song.'
      case 'offline':
        return "Couldn't reach the lyrics service."
      case 'idle':
        return 'Play a song to see its lyrics.'
      default:
        return ''
    }
  }

  const sourceLabel = (): string => {
    const src = data.source === 'ytm' ? 'YouTube Music' : data.source === 'lrclib' ? 'LRCLIB' : ''
    const cached = data.source === 'cache' ? 'Cached' : ''
    if (data.status === 'synced') {
      const wordTimed = data.lines.some((l) => l.words && l.words.length > 0 && !l.synthetic)
      return (wordTimed ? 'Word-synced' : 'Synced') + (src ? ' · ' + src : cached ? ' · ' + cached : '')
    }
    if (data.status === 'plain') return 'Not synced' + (src ? ' · ' + src : '')
    return ''
  }

  const readoutText = (): void => {
    readout.textContent = h.formatOffset(data.offset)
    readout.classList.toggle('changed', data.offset !== 0)
  }

  // ------------------------------------------------------------------ rendering
  const render = (): void => {
    rows = []
    list.textContent = ''
    activeIdx = -2
    seekHold = null // a seek aimed at the previous song's lines must never steer this one
    const synced = data.status === 'synced'
    const plain = data.status === 'plain'
    message.textContent = statusText()
    message.style.display = message.textContent ? 'block' : 'none'
    root.classList.toggle('is-plain', plain)
    root.classList.toggle('is-synced', synced)

    if (synced || plain) {
      data.lines.forEach((line, i) => {
        const node = el('div', 'bl-line')
        node.setAttribute('dir', 'auto')
        node.dataset.i = String(i)
        const row: any = { el: node, time: line.time, end: typeof line.end === 'number' ? line.end : line.time + 3, words: [], blank: !line.text, cls: '', rest: false }
        if (!line.text) {
          if (synced) {
            const dots = el('span', 'bl-dots')
            for (let d = 0; d < 3; d++) dots.appendChild(el('span', 'bl-dot'))
            node.appendChild(dots)
          }
        } else {
          const wrap = el('span', 'bl-words')
          const words = synced && line.words && line.words.length > 0 ? line.words : null
          if (words) {
            words.forEach((word, j) => {
              const span = el('span', 'bl-w', word.text)
              const end = j + 1 < words.length ? words[j + 1].time : row.end
              row.words.push({ el: span, start: word.time, end: end > word.time ? end : word.time + 0.3, pct: NaN })
              wrap.appendChild(span)
            })
          } else {
            wrap.appendChild(el('span', 'bl-w', line.text))
          }
          node.appendChild(wrap)
        }
        rows.push(row)
        list.appendChild(node)
      })
      rows.forEach((_r, i) => paintRow(i))
    }

    coverTitle.textContent = data.title
    coverArtist.textContent = data.artist
    headSub.textContent = sourceLabel()
    readoutText()
    pos = 0
    target = 0
    following = true
    layoutDirty = true
    snap = true
    resume.classList.remove('show')
    wake()
  }

  // ------------------------------------------------------------------ scrolling
  const centerOf = (i: number): number => {
    const r = rows[i]
    return r ? r.el.offsetTop + r.el.offsetHeight / 2 - vh / 2 : 0
  }
  const maxPos = (): number => Math.max(0, inner.offsetHeight - vh)

  const measure = (): void => {
    layoutDirty = false
    vh = root.clientHeight
    root.style.setProperty('--bl-vh', vh + 'px')
    if (following && isSynced() && activeIdx >= 0) target = clamp(centerOf(activeIdx), 0, maxPos())
    else target = clamp(target, 0, maxPos())
  }

  const manual = (dy: number): void => {
    if (rows.length === 0) return
    if (layoutDirty) measure()
    if (isSynced()) {
      following = false
      manualAt = performance.now()
      resume.classList.add('show')
    }
    target = clamp((following ? pos : target) + dy, 0, maxPos())
    wake()
  }

  const resumeSync = (): void => {
    following = true
    resume.classList.remove('show')
    layoutDirty = true
    wake()
  }

  scroll.addEventListener(
    'wheel',
    (e: WheelEvent) => {
      e.preventDefault()
      const dy = e.deltaMode === 1 ? e.deltaY * 32 : e.deltaMode === 2 ? e.deltaY * vh : e.deltaY
      manual(dy)
    },
    { passive: false }
  )
  let touchY = 0
  scroll.addEventListener('touchstart', (e: TouchEvent) => (touchY = e.touches[0] ? e.touches[0].clientY : 0), { passive: true })
  scroll.addEventListener(
    'touchmove',
    (e: TouchEvent) => {
      const y = e.touches[0] ? e.touches[0].clientY : touchY
      manual(touchY - y)
      touchY = y
    },
    { passive: true }
  )
  resume.addEventListener('click', resumeSync)

  /** Makes line `idx` the highlighted one right now (used by the frame loop and by a click). */
  const setActive = (idx: number): void => {
    if (idx === activeIdx) return
    const previous = activeIdx
    activeIdx = idx
    if (previous >= 0 && rows[previous]) {
      // The line that just ended is left fully sung.
      rows[previous].rest = false
    }
    rows.forEach((_r, i) => paintRow(i))
    const row = rows[idx]
    if (row) row.words.forEach((word: any) => (word.pct = NaN))
    if (following && idx >= 0) {
      if (layoutDirty) measure()
      target = clamp(centerOf(idx), 0, maxPos())
    }
  }

  list.addEventListener('click', (e: MouseEvent) => {
    const node = e.target && (e.target as HTMLElement).closest ? ((e.target as HTMLElement).closest('.bl-line') as HTMLElement | null) : null
    if (!node || !isSynced() || !better) return // Native mode hands the tab back to YouTube Music: our lines do not seek
    const i = Number(node.dataset.i)
    const r = Number.isInteger(i) ? rows[i] : null
    // Rows belong to the lyrics on screen right now (render() rebuilds them), so their times can never be a previous song's.
    if (!r || !Number.isFinite(r.time) || r.time < 0) return
    const media = seek(r.time + data.offset + cfg.globalOffset + SEEK_PAD)
    seekHold = { target: media, at: performance.now() }
    resumeSync()
    setActive(i) // highlight and scroll now, not after the player has caught up
    wake()
  })

  // ------------------------------------------------------------------ controls
  const setOffset = (value: number): void => {
    data.offset = h.clampOffset(Math.round(value * 100) / 100)
    readoutText()
    if (data.key) emit({ type: 'offset', key: data.key, offset: data.offset })
  }
  minus.addEventListener('click', (e: MouseEvent) => setOffset(data.offset - (e.shiftKey ? STEP_BIG : STEP)))
  plus.addEventListener('click', (e: MouseEvent) => setOffset(data.offset + (e.shiftKey ? STEP_BIG : STEP)))
  readout.addEventListener('click', () => setOffset(0))

  const applyModes = (): void => {
    root.classList.toggle('better', better)
    root.classList.toggle('native', !better)
    root.classList.toggle('theater', theater)
    toggle.setAttribute('aria-checked', better ? 'true' : 'false')
    barButton.classList.toggle('active', theater)
    layoutDirty = true
    snap = true
    placed = ''
  }
  const setBetter = (value: boolean, notify: boolean): void => {
    better = value
    if (!better) theater = false
    applyModes()
    wake()
    if (notify) emit({ type: 'better', value: better })
  }
  const setTheater = (value: boolean): void => {
    theater = value
    if (theater && !better) setBetter(true, true)
    applyModes()
  }
  toggle.addEventListener('click', () => setBetter(!better, true))
  theaterBtn.addEventListener('click', () => setTheater(!theater))
  closeBtn.addEventListener('click', () => setTheater(false))
  barButton.addEventListener('click', (event: MouseEvent) => {
    event.stopPropagation()
    setTheater(!theater)
  })

  const onKey = (e: KeyboardEvent): void => {
    if (e.key === 'Escape' && theater) {
      e.preventDefault()
      e.stopPropagation()
      setTheater(false)
    }
  }
  w.addEventListener('keydown', onKey, true)

  // ------------------------------------------------------------------ placement / visibility
  const ensureBarButton = (): void => {
    if (barButton.isConnected) return
    const host = doc.querySelector('ytmusic-player-bar .right-controls-buttons, ytmusic-miniplayer .ytMusicMiniPlayerRightSection')
    if (!host) return
    const anchor = host.querySelector('.expand-button')
    host.insertBefore(barButton, anchor || null)
  }

  /**
   * YouTube Music greys out its LYRICS tab (`disabled`) for songs it has no lyrics for, which are exactly
   * the songs LRCLIB often covers. While we have lyrics, that tab is made clickable and selecting it opens
   * our view in the panel ("virtual" selection: the underline moves to it, the native tab content stays put).
   */
  const sideTabs = (): any[] => Array.from(doc.querySelectorAll('ytmusic-player-page tp-yt-paper-tab'))
  const syncTabs = (): void => {
    const tabs = sideTabs()
    const lyricsTab = tabs[1]
    const paperTabs: any = doc.querySelector('ytmusic-player-page tp-yt-paper-tabs')
    const usable = better && (data.status === 'synced' || data.status === 'plain' || (data.status === 'loading' && virtual))
    const ready = !!lyricsTab && lyricsTab.hasAttribute('disabled') && usable
    for (const tab of tabs) if (tab !== lyricsTab && tab.hasAttribute('ytmd-bl-ready')) tab.removeAttribute('ytmd-bl-ready')
    if (lyricsTab && lyricsTab.hasAttribute('ytmd-bl-ready') !== ready) {
      if (ready) lyricsTab.setAttribute('ytmd-bl-ready', '')
      else lyricsTab.removeAttribute('ytmd-bl-ready')
    }
    if (virtual && (!ready || !better)) virtual = false
    if (!paperTabs) return
    paperTabs.classList.toggle('ytmd-bl-virtual', virtual)
    const content = lyricsTab && lyricsTab.parentElement
    if (virtual && lyricsTab && content && content.offsetWidth > 0) {
      paperTabs.style.setProperty('--bl-sx', String(lyricsTab.offsetWidth / content.offsetWidth))
      paperTabs.style.setProperty('--bl-tx', (lyricsTab.offsetLeft / content.offsetWidth) * 100 + '%')
    }
  }
  const onTabClick = (e: MouseEvent): void => {
    const tab = e.target && (e.target as HTMLElement).closest ? (e.target as HTMLElement).closest('ytmusic-player-page tp-yt-paper-tab') : null
    if (!tab) return
    if (tab.hasAttribute('ytmd-bl-ready')) {
      e.stopPropagation()
      e.preventDefault()
      virtual = true
      placed = ''
      syncTabs()
    } else if (virtual) {
      virtual = false
      syncTabs()
    }
  }
  doc.addEventListener('click', onTabClick, true)

  const place = (): void => {
    if (!video || !video.isConnected) video = doc.querySelector('video')
    if (video && video !== hookedVideo) {
      hookedVideo = video
      for (const name of ['play', 'playing', 'seeked', 'ratechange', 'loadedmetadata']) video.addEventListener(name, wake)
    }
    if (!tabRenderer || !tabRenderer.isConnected) tabRenderer = doc.querySelector('ytmusic-tab-renderer#tab-renderer') || doc.querySelector('ytmusic-player-page ytmusic-tab-renderer')
    if (!appLayout || !appLayout.isConnected) appLayout = doc.querySelector('ytmusic-app-layout')
    ensureBarButton()
    syncTabs()
    root.classList.toggle('playing', !!video && !video.paused && !video.ended)

    let rect: { left: number; top: number; width: number; height: number } | null = null
    if (theater) {
      const nav = doc.querySelector('ytmusic-nav-bar')
      const bar = doc.querySelector('ytmusic-player-bar, ytmusic-miniplayer')
      void nav // theater covers the top bar too (edge to edge); only the player bar stays reachable
      const top = 0
      const bottom = bar ? bar.getBoundingClientRect().top : w.innerHeight
      rect = { left: 0, top, width: w.innerWidth, height: Math.max(0, bottom - top) }
    } else if (tabRenderer && appLayout && appLayout.hasAttribute('player-page-open') && (virtual || tabRenderer.getAttribute('page-type') === LYRICS_TAB)) {
      const r = tabRenderer.getBoundingClientRect()
      if (r.width > 80 && r.height > 80) rect = { left: r.left, top: r.top, width: r.width, height: r.height }
    }

    const next = !!rect
    if (next !== shown) {
      shown = next
      root.classList.toggle('on', shown)
      if (shown) {
        layoutDirty = true
        snap = true
        wake()
      }
    }
    if (!rect) return
    const sigNow = [rect.left, rect.top, rect.width, rect.height].map((n) => Math.round(n)).join(',')
    if (sigNow !== placed) {
      placed = sigNow
      root.style.left = Math.round(rect.left) + 'px'
      root.style.top = Math.round(rect.top) + 'px'
      root.style.width = Math.round(rect.width) + 'px'
      root.style.height = Math.round(rect.height) + 'px'
      layoutDirty = true
      wake()
    }
  }

  // ------------------------------------------------------------------ per-frame work
  /**
   * The loop is demand driven. A permanent requestAnimationFrame loop (the old design) keeps the renderer producing
   * frames and querying the DOM 60 times a second even with no lyrics on screen and nothing playing: measured at
   * ~50 % of a CPU core and several hundred MB of extra memory at idle. Now a frame is only scheduled while lyrics are
   * visible AND something changes (playback running, scrolling, layout pending); everything that can change that
   * (events, setters, a 1 Hz safety timer) calls wake().
   * Even while playing, frames only run while something actually moves (a word sweep, the scroll easing, a seek hold).
   * Between those moments (unsynced or Native-mode lyrics, word animation off, gaps, a finished line) a single timeout
   * wakes the loop at the next line start instead of drawing ~60 identical frames a second.
   */
  const wake = (): void => {
    if (nextTimer) {
      w.clearTimeout(nextTimer)
      nextTimer = 0
    }
    if (!raf && !destroyed && !doc.hidden) raf = w.requestAnimationFrame(frame)
  }
  const wakeIn = (ms: number): void => {
    if (nextTimer) w.clearTimeout(nextTimer)
    nextTimer = destroyed ? 0 : w.setTimeout(() => {
      nextTimer = 0
      wake()
    }, Math.max(0, Math.min(ms, 2_147_000_000)))
  }

  const frame = (now: number): void => {
    raf = 0
    if (doc.hidden) return
    if (step(now)) raf = w.requestAnimationFrame(frame)
  }

  /** One frame of work. Returns true while another frame is needed. */
  const step = (now: number): boolean => {
    try {
      tick++
      let dt = Math.min(0.064, Math.max(0.001, (now - lastNow) / 1000))
      // Waking from a sleep inside a running timeline eases exactly like the continuous loop it replaces did.
      if (waited) dt = frameDt
      else if (now - lastNow < 64) frameDt = dt
      waited = false
      lastNow = now
      if (!shown) return false

      if (layoutDirty) measure()

      let animating = false
      let wait = Infinity // ms until the next visible change when nothing animates in between
      if (isSynced()) {
        const playing = !!video && !video.paused && !video.ended
        const media = h.heldTime(seekHold, video ? video.currentTime : 0, performance.now(), playing)
        if (!media.held) seekHold = null
        const t = h.lyricTime(media.time, data.offset + cfg.globalOffset)
        setActive(h.findActiveIndex(data.lines, t))
        const row = rows[activeIdx]
        if (row) {
          const rest = t > row.end + 1
          if (rest !== row.rest) {
            row.rest = rest
            paintRow(activeIdx)
          }
          for (const word of row.words) {
            const pct = Math.round((-12 + 124 * h.wordProgress(word.start, word.end, t)) * 10) / 10
            if (pct !== word.pct) {
              word.pct = pct
              word.el.style.setProperty('--p', String(pct))
            }
          }
        }
        if (!following && performance.now() - manualAt > RESUME_AFTER_MS) resumeSync()
        if (!following) wait = Math.max(0, manualAt + RESUME_AFTER_MS - performance.now()) + 1
        // Native mode shows YouTube's own lyrics: nothing of ours is visible, so nothing needs to follow playback.
        if (playing && better) {
          const rate = video.playbackRate > 0 ? video.playbackRate : 1
          const words = row && cfg.wordAnimation ? row.words : []
          if (words.length > 0 && t >= words[0].start && t < words[words.length - 1].end) animating = true // the sweep
          else {
            let at = Infinity // lyric time of the next change: next line, first word of this one, or this line resting
            const nextLine = data.lines[activeIdx + 1]
            if (nextLine && Number.isFinite(nextLine.time)) at = nextLine.time
            if (words.length > 0 && t < words[0].start) at = Math.min(at, words[0].start)
            if (row && !row.rest) at = Math.min(at, row.end + 1)
            if (at > t && at < Infinity) wait = Math.min(wait, ((at - t) / rate) * 1000 + 4)
          }
        }
      }

      const diff = target - pos
      if (Math.abs(diff) > 0.2) {
        pos += diff * (snap ? 1 : 1 - Math.exp(-dt * cfg.scrollSpeed))
        inner.style.transform = 'translate3d(0,' + (-pos).toFixed(2) + 'px,0)'
      } else if (diff !== 0) {
        pos = target
        inner.style.transform = 'translate3d(0,' + (-pos).toFixed(2) + 'px,0)'
      }
      snap = false
      if (animating || Math.abs(target - pos) > 0.2 || layoutDirty || seekHold !== null) return true
      if (wait < Infinity) {
        waited = true
        wakeIn(wait)
      }
      return false
    } catch {
      return false /* the 1 Hz timer wakes the loop again; never spin on an error */
    }
  }

  const resizeObserver = new ResizeObserver(() => {
    layoutDirty = true
    if (shown) wake()
  })
  resizeObserver.observe(root)

  const mount = (): void => {
    if (!doc.body) return
    if (!root.isConnected) doc.body.appendChild(root)
  }
  mount()
  // Safety net and placement: once a second while the page is visible, plus on page transitions. Nothing runs at all while
  // the window is hidden or minimized (the interval is cleared and re-armed on visibilitychange), and a paused player with
  // no lyrics on screen has nothing to place, so those ticks return immediately.
  // Opening the player page is an attribute flip on <ytmusic-app-layout>, not a navigation: while the tick is idle
  // (paused, player page closed) this one attribute observer is what wakes it again.
  let layoutObserver: MutationObserver | null = null
  let layoutWatched: Element | null = null
  const watchLayout = (): void => {
    if (!appLayout || appLayout === layoutWatched) return
    layoutWatched = appLayout
    if (layoutObserver) layoutObserver.disconnect()
    layoutObserver = new MutationObserver(() => slowTick())
    layoutObserver.observe(appLayout, { attributes: true, attributeFilter: ['player-page-open'] })
  }
  const slowTick = (): void => {
    if (doc.hidden || destroyed) return
    watchLayout()
    const idle = !shown && !theater && !!appLayout && !appLayout.hasAttribute('player-page-open') && !!video && video.paused && root.isConnected
    if (idle) return
    mount()
    place()
    if (shown) wake()
  }
  let mountTimer = 0
  const armTick = (): void => {
    if (!mountTimer && !doc.hidden && !destroyed) mountTimer = w.setInterval(slowTick, 1000)
  }
  const disarmTick = (): void => {
    if (mountTimer) w.clearInterval(mountTimer)
    mountTimer = 0
  }
  const onShow = (): void => {
    root.classList.toggle('win-hidden', doc.hidden)
    if (doc.hidden) disarmTick()
    else armTick()
    slowTick()
  }
  armTick()
  doc.addEventListener('visibilitychange', onShow)
  doc.addEventListener('yt-navigate-finish', onShow)

  applyModes()
  readoutText()
  place()
  wake()

  // ------------------------------------------------------------------ API for main
  w.__ytmdBL = {
    setLyrics(payload: PageLyrics): void {
      if (!payload || typeof payload !== 'object') return
      const lines = Array.isArray(payload.lines) ? payload.lines : []
      data = {
        key: String(payload.key || ''),
        status: String(payload.status || 'idle'),
        source: String(payload.source || ''),
        title: String(payload.title || ''),
        artist: String(payload.artist || ''),
        art: String(payload.art || ''),
        offset: h.clampOffset(Number(payload.offset) || 0),
        lines
      }
      setArt(data.art)
      // Count and ends of the timeline too: a refreshed lookup under the same key must rebuild the rows it clicks on.
      const first = lines.length > 0 && lines[0] ? lines[0].time : 0
      const last = lines.length > 0 && lines[lines.length - 1] ? lines[lines.length - 1].time : 0
      const next = [data.key, data.status, data.source, lines.length, first, last].join('|')
      if (next !== sig) {
        sig = next
        render()
      } else {
        readoutText()
      }
    },
    /** The track changed; the lyrics are still being looked up. */
    pending(): void {
      sig = 'pending'
      data = { ...data, key: '', status: 'loading', source: '', lines: [], offset: 0 }
      render()
    },
    setConfig(config: {
      better?: boolean
      wordAnimation?: boolean
      fontScale?: number
      blur?: number
      scrollSpeed?: number
      globalOffset?: number
    }): void {
      if (!config) return
      if (typeof config.better === 'boolean' && config.better !== better) setBetter(config.better, false)
      const num = (v: unknown, lo: number, hi: number, fallback: number): number => {
        const n = typeof v === 'number' ? v : Number(v)
        return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : fallback
      }
      cfg = {
        wordAnimation: config.wordAnimation === undefined ? cfg.wordAnimation : !!config.wordAnimation,
        scrollSpeed: num(config.scrollSpeed, 2, 14, cfg.scrollSpeed),
        globalOffset: num(config.globalOffset, -5, 5, cfg.globalOffset)
      }
      root.classList.toggle('no-words', !cfg.wordAnimation)
      root.style.setProperty('--bl-scale', String(num(config.fontScale, 0.7, 1.6, 1)))
      const blurPx = num(config.blur, 0, 6, 1.4)
      root.style.setProperty('--bl-blur', blurPx + 'px')
      // Per-line blur filters cost a layer each: only when the user picked a deliberately strong blur.
      root.classList.toggle('blur-lines', blurPx > 2)
      layoutDirty = true
      wake()
    },
    setTheater(value: boolean): void {
      setTheater(!!value)
    },
    toggleTheater(): void {
      setTheater(!theater)
    },
    destroy(): void {
      destroyed = true
      w.cancelAnimationFrame(raf)
      if (nextTimer) w.clearTimeout(nextTimer)
      nextTimer = 0
      disarmTick()
      if (layoutObserver) layoutObserver.disconnect()
      doc.removeEventListener('visibilitychange', onShow)
      doc.removeEventListener('yt-navigate-finish', onShow)
      if (hookedVideo) for (const name of ['play', 'playing', 'seeked', 'ratechange', 'loadedmetadata']) hookedVideo.removeEventListener(name, wake)
      resizeObserver.disconnect()
      w.removeEventListener('keydown', onKey, true)
      doc.removeEventListener('click', onTabClick, true)
      virtual = false
      syncTabs()
      const readyTab = doc.querySelector('ytmusic-player-page tp-yt-paper-tab[ytmd-bl-ready]')
      if (readyTab) readyTab.removeAttribute('ytmd-bl-ready')
      root.remove()
      barButton.remove()
      delete w.__ytmdBL
    }
  }
}
