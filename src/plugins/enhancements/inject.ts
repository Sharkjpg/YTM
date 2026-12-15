/* eslint-disable @typescript-eslint/no-explicit-any */

export interface BarConfig {
  actions?: string[]
  quickButtons: boolean
  qualityBadge: boolean
  statusPill: boolean
}

/**
 * In-page player-bar enhancements: quick-access buttons, an audio quality badge and a "playing on" pill.
 * Serialized with toString (self-contained); `describe` is shared/themes.describeAudioFormat passed in.
 *
 * Error boundary: every piece runs inside its own try/catch on a slow timer, and each piece only touches
 * elements it created itself. If YouTube changes its markup the worst case is that a button or badge does
 * not appear; playback and the rest of the page are never affected.
 */
export function playerBarBridge(describe: (codecs: string) => string): void {
  const w = window as any
  if (w.__ytmdBar && typeof w.__ytmdBar.destroy === 'function') w.__ytmdBar.destroy()
  const doc = document
  // NOTE: keep in sync with PAGE_EVENT_ACTION in src/shared/constants.ts (tests/enhancements.test.ts checks).
  const EVENT = '__ytmd:action'
  let cfg: BarConfig = { quickButtons: true, qualityBadge: true, statusPill: true }
  // What the account says was last played on another device (set by the Other Devices plugin; null = nothing to show).
  let remote: { title: string; artist: string; playing: boolean } | null = null

  const send = (action: string): void => {
    try {
      w.dispatchEvent(new CustomEvent(EVENT, { detail: action }))
    } catch {
      /* page is going away */
    }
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
  const button = (title: string, path: string, action: string, low = false): any => {
    const b = doc.createElement('button')
    b.type = 'button'
    b.className = 'ytmd-bar-btn'
    if (low) b.setAttribute('data-ytmd-low', '')
    b.title = title
    b.setAttribute('aria-label', title)
    b.appendChild(svg(path))
    b.dataset.action = action
    b.addEventListener('click', (e) => {
      e.stopPropagation()
      send(action)
    })
    return b
  }

  // ---- status chip ("Playing on this PC"): lives INSIDE the quick-button cluster so it can never float over the sidebar
  const pill = doc.createElement('div')
  pill.id = 'ytmd-status'
  const dot = doc.createElement('span')
  dot.className = 'ytmd-status-dot'
  const label = doc.createElement('span')
  label.className = 'ytmd-status-text'
  pill.append(dot, label)
  pill.addEventListener('click', (event) => {
    if (!pill.classList.contains('elsewhere')) return
    event.stopPropagation()
    send('continue-remote')
  })

  // ---- quick buttons (all Material-style filled glyphs on a 24px grid, rendered at 20px)
  const group = doc.createElement('div')
  group.className = 'ytmd-bar-actions'
  const buttons = [
    button('Mini player', 'M19 7H5a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2zm0 10H5V9h14v8zm-6-3h5v-3h-5v3z', 'mini-player'),
    button('Equalizer & sound', 'M3 17v2h6v-2H3zM3 5v2h10V5H3zm10 16v-2h8v-2h-8v-2h-2v6h2zM7 9v2H3v2h4v2h2V9H7zm14 4v-2H11v2h10zm-6-4h2V7h4V5h-4V3h-2v6z', 'eq'),
    button('Sleep timer', 'M12.3 3a9 9 0 1 0 8.7 11.4A7 7 0 0 1 12.3 3z', 'sleep'),
    button('Devices & integrations', 'M4 6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-5v2h2v2H9v-2h2v-2H6a2 2 0 0 1-2-2V6zm2 0v9h12V6H6z', 'devices', true)
  ]
  group.append(pill, ...buttons)

  // ---- quality badge
  const badge = doc.createElement('span')
  badge.className = 'ytmd-quality'
  badge.title = 'Audio format being played (from the player stats)'

  const guarded = (fn: () => void): void => {
    try {
      fn()
    } catch {
      /* never let a markup change surface as an error */
    }
  }

  // A destroyed instance must never touch the page again: refreshes queued by focus/navigation events (setTimeout) can
  // still fire after destroy(), and a re-mounted cluster would be orphaned (no bridge left to remove it).
  let destroyed = false
  // Nodes left behind by an older instance that lost its bridge reference would sit next to ours forever.
  guarded(() => doc.querySelectorAll('.ytmd-bar-actions, .ytmd-quality').forEach((n) => n.remove()))

  const mount = (): void => {
    if (destroyed) return
    guarded(attachWheel)
    guarded(() => {
      const host = doc.querySelector('ytmusic-player-bar .right-controls-buttons, ytmusic-miniplayer .ytMusicMiniPlayerRightSection')
      if (cfg.quickButtons && host && !group.isConnected) host.insertBefore(group, host.firstChild)
      if (!cfg.quickButtons && group.isConnected) group.remove()
    })
    guarded(() => {
      const left = doc.querySelector('ytmusic-player-bar .left-controls, ytmusic-miniplayer .ytMusicMiniPlayerLeftSection')
      if (cfg.qualityBadge && left && !badge.isConnected) left.appendChild(badge)
      if (!cfg.qualityBadge && badge.isConnected) badge.remove()
    })
    guarded(() => {
      pill.style.display = cfg.statusPill ? '' : 'none'
    })
    guarded(hideNativeSlider)
  }

  // Keep wheel and drag gestures local; playerBridge handles surface clicks.
  const INTERACTIVE =
    'button, a[href], input, select, textarea, [role="button"], [role="slider"], [role="menu"], [role="menuitem"], [role="listbox"], [role="option"], ' +
    'tp-yt-paper-icon-button, tp-yt-paper-slider, tp-yt-paper-button, yt-icon-button, ytmusic-menu-renderer, ytmusic-like-button-renderer, ' +
    'ytmusic-play-pause-button-renderer, #progress-bar, #volume-slider, #expand-volume-slider, .title, .byline, .subtitle, ' +
    '.thumbnail-image-wrapper, #thumbnail, #song-image, .ytmd-bar-actions, #ytmd-status'
  const inDeadSpace = (e: Event): boolean => {
    const path = typeof e.composedPath === 'function' ? e.composedPath() : []
    let inBar = false
    for (const node of path) {
      const el = node as any
      if (!el || el.nodeType !== 1) continue
      if (typeof el.matches === 'function' && el.matches(INTERACTIVE)) return false
      if (el.localName === 'ytmusic-player-bar') inBar = true
    }
    return inBar
  }
  const onBarWheel = (e: Event): void => {
    if (inDeadSpace(e) && e.cancelable) e.preventDefault() // the bar never scrolls what is behind it
  }
  const onBarDrag = (e: Event): void => {
    if (inDeadSpace(e)) e.preventDefault() // no text selection / drag ghost from the bar's blank space
  }
  // The non-passive wheel listeners sit on the player bar itself (and on the volume card), not on the document: a
  // non-passive document wheel listener makes every scroll anywhere in the page wait for the main thread.
  // mount() (re)attaches them whenever YouTube Music inserts or replaces the bar.
  let wheelBars: any[] = []
  const WHEEL_OPTS = { capture: true, passive: false }
  const attachWheel = (): void => {
    const bars = Array.from(doc.querySelectorAll('ytmusic-player-bar'))
    if (bars.length === wheelBars.length && bars.every((b, i) => b === wheelBars[i])) return
    for (const bar of wheelBars) {
      bar.removeEventListener('wheel', onBarWheel, true)
      bar.removeEventListener('wheel', onVolWheel, true)
    }
    for (const bar of bars) {
      bar.addEventListener('wheel', onBarWheel, WHEEL_OPTS)
      bar.addEventListener('wheel', onVolWheel, WHEEL_OPTS)
    }
    wheelBars = bars
  }
  doc.addEventListener('mousedown', onBarDrag, true)
  doc.addEventListener('dragstart', onBarDrag, true)

  /**
   * Volume popover. YouTube Music expands its own slider inline inside the bar (next to our status chip); that slider is
   * hidden and replaced by a compact vertical one in a floating card ABOVE the speaker button. The button itself stays
   * YouTube's own, so a click still mutes / unmutes. The card lives on <body> (the bar's backdrop blur would otherwise
   * trap and clip it) with a z-index above the bar, the lyrics theater and the Better / Native pill. Hovering, focusing or
   * scrolling the button opens it; a short close delay plus an invisible bridge lets the pointer travel up onto it.
   */
  const VOL_BTN =
    'ytmusic-player-bar tp-yt-paper-icon-button.volume, ytmusic-player-bar #volume-button, ytmusic-player-bar [aria-label="Mute"], ytmusic-player-bar [aria-label="Unmute"]'
  const VOL_NATIVE = 'ytmusic-player-bar #volume-slider, ytmusic-player-bar #expand-volume-slider, ytmusic-player-bar tp-yt-paper-slider.volume-slider'
  const VOL_CLOSE_MS = 320
  const VOL_STEP = 5
  let volPop: any = null
  let volRange: any = null
  let volLabel: any = null
  let volBtn: any = null
  let volTimer: any = 0
  let volDragging = false
  let volDimmed: any = null
  const hiddenNative: any[] = []

  const volPlayer = (): any => {
    const p = doc.getElementById('movie_player') as any
    return p && typeof p.getVolume === 'function' ? p : null
  }
  const readVol = (): number => {
    try {
      const p = volPlayer()
      if (p) return p.isMuted && p.isMuted() ? 0 : Math.min(100, Math.max(0, Math.round(Number(p.getVolume()) || 0)))
    } catch {
      /* fall back to the element */
    }
    const v = doc.querySelector('video') as HTMLVideoElement | null
    return v ? (v.muted ? 0 : Math.round(v.volume * 100)) : 0
  }
  const paintVol = (n: number): void => {
    if (!volRange) return
    volRange.value = String(n)
    volRange.style.setProperty('--v', n + '%')
    volRange.setAttribute('aria-valuetext', n + '%')
    volLabel.textContent = String(n)
  }
  const writeVol = (value: number): void => {
    const n = Math.min(100, Math.max(0, Math.round(value)))
    try {
      const p = volPlayer()
      if (p) {
        p.setVolume(n)
        if (n > 0 && p.isMuted && p.isMuted()) p.unMute()
      } else {
        const v = doc.querySelector('video') as HTMLVideoElement | null
        if (v) {
          v.volume = n / 100
          if (n > 0) v.muted = false
        }
      }
    } catch {
      /* the player is mid-navigation */
    }
    paintVol(n)
  }

  const hideNativeSlider = (): void => {
    doc.querySelectorAll(VOL_NATIVE).forEach((el: any) => {
      if (el.style.getPropertyValue('display') === 'none') return
      el.style.setProperty('display', 'none', 'important')
      hiddenNative.push(el)
    })
  }

  const buildVol = (): void => {
    if (volPop && volPop.isConnected) return
    const pop = doc.createElement('div')
    pop.className = 'ytmd-volpop'
    pop.setAttribute('role', 'group')
    pop.setAttribute('aria-label', 'Volume')
    const label = doc.createElement('span')
    label.className = 'ytmd-volpop-val'
    const track = doc.createElement('div')
    track.className = 'ytmd-volpop-track'
    const range = doc.createElement('input')
    range.type = 'range'
    range.min = '0'
    range.max = '100'
    range.step = '1'
    range.className = 'ytmd-volpop-range'
    range.setAttribute('aria-label', 'Volume')
    range.addEventListener('input', () => writeVol(Number(range.value)))
    range.addEventListener('pointerdown', () => {
      volDragging = true
    })
    track.appendChild(range)
    pop.append(label, track)
    pop.addEventListener('wheel', onVolWheel, WHEEL_OPTS)
    doc.body.appendChild(pop)
    volPop = pop
    volRange = range
    volLabel = label
  }

  const dimPill = (on: boolean): void => {
    if (volDimmed && (!on || !volDimmed.isConnected)) {
      volDimmed.style.opacity = ''
      volDimmed.style.pointerEvents = ''
      volDimmed = null
    }
    if (!on || volDimmed || !volPop) return
    // Only the Better / Native pill that would actually sit under the card gives way.
    const pill = doc.querySelector('#ytmd-bl.on .bl-pill') as any
    if (!pill) return
    const a = pill.getBoundingClientRect()
    const b = volPop.getBoundingClientRect()
    if (a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top) {
      pill.style.opacity = '0.12'
      pill.style.pointerEvents = 'none'
      volDimmed = pill
    }
  }
  const volOpen = (): boolean => !!volPop && volPop.classList.contains('open')
  const closeVol = (): void => {
    if (volTimer) w.clearTimeout(volTimer)
    volTimer = 0
    if (volPop) volPop.classList.remove('open')
    dimPill(false)
  }
  const cancelClose = (): void => {
    if (volTimer) w.clearTimeout(volTimer)
    volTimer = 0
  }
  const scheduleClose = (): void => {
    if (volTimer || !volOpen()) return
    volTimer = w.setTimeout(() => {
      volTimer = 0
      if (volDragging) return // released outside: closes on pointerup
      if (volPop && (volPop.matches(':hover') || volPop.contains(doc.activeElement))) return
      if (volBtn && (volBtn.matches(':hover') || volBtn === doc.activeElement || volBtn.contains(doc.activeElement))) return
      closeVol()
    }, VOL_CLOSE_MS)
  }
  const openVol = (btn: any): void => {
    cancelClose()
    volBtn = btn
    buildVol()
    hideNativeSlider()
    paintVol(readVol())
    const r = btn.getBoundingClientRect()
    const pw = volPop.offsetWidth || 44
    const ph = volPop.offsetHeight || 150
    volPop.style.left = Math.round(Math.min(Math.max(8, r.left + r.width / 2 - pw / 2), Math.max(8, w.innerWidth - pw - 8))) + 'px'
    volPop.style.top = Math.round(Math.max(8, r.top - ph - 8)) + 'px'
    volPop.classList.add('open')
    dimPill(true)
  }

  const onVolOver = (e: any): void => {
    const t = e.target
    if (!t || typeof t.closest !== 'function') return
    const btn = t.closest(VOL_BTN)
    if (btn) openVol(btn)
    else if (volOpen()) {
      if (volPop.contains(t)) cancelClose()
      else scheduleClose()
    }
  }
  const onVolOut = (e: any): void => {
    if (!e.relatedTarget) scheduleClose() // the pointer left the window
  }
  const onVolFocus = (e: any): void => {
    const t = e.target
    if (!t || typeof t.closest !== 'function') return
    const btn = t.closest(VOL_BTN)
    if (btn) openVol(btn)
    else if (volOpen() && !volPop.contains(t)) scheduleClose()
  }
  const onVolKey = (e: any): void => {
    if (e.key === 'Escape' && volOpen()) closeVol()
  }
  const onVolUp = (): void => {
    if (!volDragging) return
    volDragging = false
    scheduleClose()
  }
  const onVolWheel = (e: any): void => {
    const t = e.target
    if (!t || typeof t.closest !== 'function') return
    const btn = t.closest(VOL_BTN)
    if (!btn && !(volPop && volPop.contains(t))) return
    if (e.cancelable) e.preventDefault()
    if (e.deltaY === 0) return
    if (btn) openVol(btn)
    writeVol(readVol() + (e.deltaY < 0 ? VOL_STEP : -VOL_STEP))
  }
  const onVolChange = (e: any): void => {
    if (!e.target || e.target.tagName !== 'VIDEO' || !volOpen() || volDragging) return
    paintVol(readVol())
  }
  doc.addEventListener('mouseover', onVolOver, true)
  doc.addEventListener('mouseout', onVolOut, true)
  doc.addEventListener('focusin', onVolFocus, true)
  doc.addEventListener('keydown', onVolKey, true)
  doc.addEventListener('pointerup', onVolUp, true)
  doc.addEventListener('pointercancel', onVolUp, true)
  doc.addEventListener('volumechange', onVolChange, true)

  let lastQuality = 0
  const update = (): void => {
    if (destroyed) return
    mount()
    guarded(() => {
      const video = doc.querySelector('video') as HTMLVideoElement | null
      const playing = !!video && !video.paused && !video.ended
      const elsewhere = !!remote && !playing
      pill.classList.toggle('playing', playing)
      pill.classList.toggle('elsewhere', elsewhere)
      let text: string
      let tip: string
      if (elsewhere && remote) {
        // textContent only: the title came from the page's own data, never markup.
        text = (remote.playing ? 'Playing on phone: ' : 'Played on phone: ') + remote.title + ' — Click to play here'
        tip =
          (remote.playing ? 'Probably playing' : 'Last played') + ' on another device (e.g. your phone): ' + remote.title + (remote.artist ? ' - ' + remote.artist : '') +
          '. Click to play it here. (This only resumes it on this PC; it cannot pause or skip on your phone.)'
      } else {
        text = playing ? 'This PC: playing' : video && video.currentSrc ? 'This PC: paused' : 'This PC: idle'
        tip = playing ? 'Playing on this PC' : video && video.currentSrc ? 'Paused on this PC' : 'Nothing playing on this PC'
      }
      // Written only when they change: an unchanged write is still a DOM mutation (style, layout, observers).
      if (label.textContent !== text) label.textContent = text
      if (pill.title !== tip) pill.title = tip
    })
    guarded(() => {
      const now = Date.now()
      if (!cfg.qualityBadge || now - lastQuality < 3000) return
      lastQuality = now
      const player = doc.getElementById('movie_player') as any
      const stats = player && typeof player.getStatsForNerds === 'function' ? player.getStatsForNerds() : null
      const text = stats && typeof stats.codecs === 'string' ? describe(stats.codecs) : ''
      if (badge.textContent !== text) badge.textContent = text
      badge.style.display = text ? '' : 'none'
    })
  }

  // Play state and the codec badge follow the <video>'s own events. Media events do not bubble, but a capturing listener
  // on the document sees them for whichever <video> the page currently uses: no element hooking, no polling for it.
  const onMedia = (e?: Event): void => {
    if (e && e.target && (e.target as Element).tagName !== 'VIDEO') return
    lastQuality = 0
    update()
  }
  const MEDIA_EVENTS = ['play', 'pause', 'ended', 'loadedmetadata', 'emptied']
  for (const name of MEDIA_EVENTS) doc.addEventListener(name, onMedia, true)
  // The 5 s heartbeat is only a safety net, and a hidden window or a paused player has nothing to refresh
  // (the media events above wake it up the moment that changes).
  const heartbeat = (): void => {
    if (doc.hidden) return
    const v = doc.querySelector('video') as HTMLVideoElement | null
    if (v && v.paused && mounted()) return
    update()
    // update() above already mounts a cluster that went missing (e.g. the player bar was replaced without a page-transition
    // event). If it is still not mounted the bar is not there yet: observe so it is mounted the moment it appears.
    if (!mounted()) watch()
  }
  let timer = 0
  const armHeartbeat = (): void => {
    if (!timer && !doc.hidden) timer = w.setInterval(heartbeat, 5000)
  }
  const disarmHeartbeat = (): void => {
    if (timer) w.clearInterval(timer)
    timer = 0
  }
  armHeartbeat()
  update()

  /**
   * ... and three ways to MOUNT that do not depend on timing, so the cluster appears however slowly the page loads:
   *  1. a MutationObserver: the moment YouTube Music inserts (or re-inserts) the player bar, we mount next to it;
   *  2. a retry loop with backoff (150 ms doubling up to 3 s) that runs until the first successful mount and again
   *     whenever the cluster goes missing;
   *  3. re-checks on every page transition, tab visibility change, focus and bfcache restore.
   */
  const mounted = (): boolean => (!cfg.quickButtons || group.isConnected) && (!cfg.qualityBadge || badge.isConnected)
  let scheduled: any = null
  const schedule = (): void => {
    if (scheduled) return
    scheduled = w.setTimeout(() => {
      scheduled = null
      mount()
    }, 60)
  }
  const observer = new MutationObserver(() => {
    if (!mounted()) schedule()
    else unwatch() // mounted: stop being woken by every DOM change YouTube Music makes
  })
  const watchTarget = doc.documentElement
  let watching = false
  const watch = (): void => {
    if (watching || !watchTarget) return
    watching = true
    observer.observe(watchTarget, { childList: true, subtree: true })
  }
  const unwatch = (): void => {
    if (!watching) return
    watching = false
    observer.disconnect()
  }
  watch()

  let retryTimer: any = null
  let delay = 150
  const retry = (): void => {
    retryTimer = null
    if (destroyed) return
    mount()
    if (mounted()) {
      delay = 150
      unwatch()
      return
    }
    delay = Math.min(3000, delay * 2)
    retryTimer = w.setTimeout(retry, delay)
  }
  const kick = (): void => {
    delay = 150
    if (!retryTimer) retryTimer = w.setTimeout(retry, 0)
  }
  kick()

  const onNavigate = (): void => {
    lastQuality = 0
    watch()
    kick()
    w.setTimeout(update, 50)
    w.setTimeout(update, 600)
  }
  const onVisible = (): void => {
    if (doc.hidden) {
      disarmHeartbeat() // hidden or minimized: no timer at all until the window is shown again
      return
    }
    armHeartbeat()
    onNavigate()
  }
  doc.addEventListener('yt-navigate-finish', onNavigate)
  doc.addEventListener('visibilitychange', onVisible)
  w.addEventListener('focus', onNavigate)
  w.addEventListener('pageshow', onNavigate)

  w.__ytmdBar = {
    /** `{ title, artist, playing }` or null. Validated here too: it is rendered, so only plain bounded strings pass. */
    setRemote(next: any): void {
      const ok = next && typeof next.title === 'string' && typeof next.artist === 'string'
      remote = ok ? { title: next.title.slice(0, 120), artist: next.artist.slice(0, 120), playing: next.playing === true } : null
      update()
    },
    setConfig(next: Partial<BarConfig>): void {
      cfg = {
        actions: next.actions ?? cfg.actions,
        quickButtons: next.quickButtons === undefined ? cfg.quickButtons : !!next.quickButtons,
        qualityBadge: next.qualityBadge === undefined ? cfg.qualityBadge : !!next.qualityBadge,
        statusPill: next.statusPill === undefined ? cfg.statusPill : !!next.statusPill
      }
      const visible = buttons.filter(b => !cfg.actions || cfg.actions.includes(b.dataset.action))
      group.replaceChildren(pill, ...visible)
      lastQuality = 0
      update()
    },
    destroy(): void {
      destroyed = true
      disarmHeartbeat()
      observer.disconnect()
      for (const name of MEDIA_EVENTS) doc.removeEventListener(name, onMedia, true)
      if (retryTimer) w.clearTimeout(retryTimer)
      if (scheduled) w.clearTimeout(scheduled)
      doc.removeEventListener('mousedown', onBarDrag, true)
      doc.removeEventListener('dragstart', onBarDrag, true)
      doc.removeEventListener('mouseover', onVolOver, true)
      doc.removeEventListener('mouseout', onVolOut, true)
      doc.removeEventListener('focusin', onVolFocus, true)
      doc.removeEventListener('keydown', onVolKey, true)
      doc.removeEventListener('pointerup', onVolUp, true)
      doc.removeEventListener('pointercancel', onVolUp, true)
      for (const bar of wheelBars) {
        bar.removeEventListener('wheel', onBarWheel, true)
        bar.removeEventListener('wheel', onVolWheel, true)
      }
      wheelBars = []
      doc.removeEventListener('volumechange', onVolChange, true)
      closeVol()
      if (volPop) volPop.remove()
      for (const el of hiddenNative) el.style.removeProperty('display')
      doc.removeEventListener('yt-navigate-finish', onNavigate)
      doc.removeEventListener('visibilitychange', onVisible)
      w.removeEventListener('focus', onNavigate)
      w.removeEventListener('pageshow', onNavigate)
      group.remove()
      badge.remove()
      delete w.__ytmdBar
    }
  }
}
