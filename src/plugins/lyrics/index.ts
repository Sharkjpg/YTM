import { Notification, app, clipboard, net } from 'electron'
import { join } from 'node:path'
import { execInPage, whenYtmSettled } from '../../main/page-injector'
import { IDLE_LYRICS, getLyrics, setLyrics } from '../../main/lyrics-state'
import { sanitizeImageUrl } from '../../main/security/validators'
import { prepareLines } from '../../shared/lyrics'
import type { LyricLine, LyricsPayload } from '../../shared/types'
import type { PluginDefinition } from '../types'
import type { PageLyrics } from './better-lyrics/inject'
import { BETTER_LYRICS_CSS } from './better-lyrics/css'
import { bridgeSource } from './better-lyrics/source'
import { LyricsCache } from './cache'
import { cleanTitle, plainToLines, toLrc, trackKey } from './lrc'
import { fetchLrclib } from './lrclib'
import { OffsetStore } from './offsets'
import { attachLyricsPageRelay } from './relay'
import { buildPageConfig } from './page-config'
import { sanitizeYtmResult, ytmLyricsFetcher } from './ytm-fallback'
import type { YtmLyrics } from './ytm-fallback'

const VIDEO_ID = /^[\w-]{6,20}$/

export const lyricsPlugin: PluginDefinition = {
  id: 'lyrics',
  name: 'Live Lyrics',
  description:
    'Better Lyrics: smooth word-by-word synced lyrics inside YouTube Music (LRCLIB first, YouTube Music timed/plain lyrics as fallback, cached locally), plus a side panel (L) and a Stream Deck key. Looking up lyrics sends the track title/artist to lrclib.net.',
  defaultEnabled: true,
  defaults: {
    pageUi: true,
    betterMode: true,
    wordAnimation: true,
    lyricsFont: 100,
    blur: 1.5,
    scrollSpeed: 7,
    globalOffset: 0,
    mode: 'panel',
    fontSize: 'medium',
    cinema: false,
    fallbackYtm: true
  },
  fields: [
    {
      type: 'boolean',
      key: 'pageUi',
      label: 'Better Lyrics inside YouTube Music',
      description: 'Replaces the LYRICS tab with the synced view, adds a theater button to the player bar and a control pill (sync offset, Better/Native, theater).'
    },
    { type: 'boolean', key: 'betterMode', label: 'Use Better Lyrics (off = native YouTube Music lyrics)', description: 'Also switchable from the pill on the lyrics view.' },
    { type: 'boolean', key: 'wordAnimation', label: 'Word-by-word animation', description: 'Off = the whole active line lights up at once.' },
    { type: 'range', key: 'lyricsFont', label: 'Lyrics font size', min: 70, max: 160, step: 5, unit: '%' },
    { type: 'range', key: 'blur', label: 'Blur on inactive lines', min: 0, max: 6, step: 0.5, unit: ' px' },
    { type: 'range', key: 'scrollSpeed', label: 'Auto-scroll speed', description: 'How quickly the active line glides to the center.', min: 2, max: 14, step: 1 },
    { type: 'range', key: 'globalOffset', label: 'Global timing offset', description: 'Applied to every song on top of its own offset. Positive = lyrics later.', min: -2, max: 2, step: 0.05, unit: ' s' },
    { type: 'section', key: 'side-panel', label: 'Side panel (press L)' },
    {
      type: 'select',
      key: 'mode',
      label: 'Side panel (L) view',
      options: [
        { value: 'panel', label: 'Side panel' },
        { value: 'full', label: 'Full window' }
      ]
    },
    {
      type: 'select',
      key: 'fontSize',
      label: 'Side panel text size',
      options: [
        { value: 'small', label: 'Small' },
        { value: 'medium', label: 'Medium' },
        { value: 'large', label: 'Large' }
      ]
    },
    { type: 'boolean', key: 'cinema', label: 'Cinema mode (side panel)', description: 'Full window with larger text; hides the controls until you move the mouse.' },
    { type: 'boolean', key: 'fallbackYtm', label: 'Fall back to YouTube Music lyrics', description: 'Timed lyrics when YouTube has them, otherwise plain text (no highlighting).' }
  ],

  start(ctx) {
    const { windows, store, userDataPath } = ctx.services
    const cache = new LyricsCache(join(userDataPath, 'lyrics-cache'))
    const offsets = new OffsetStore(join(userDataPath, 'lyrics-offsets.json'))

    let currentKey = ''
    let ticket = 0
    let debounce: NodeJS.Timeout | null = null
    let cssKey: string | null = null

    // ---------------------------------------------------------------- in-page Better Lyrics
    const pageEnabled = (): boolean => ctx.settings.get().pageUi !== false

    const pushPage = (payload: LyricsPayload = getLyrics()): void => {
      const wc = windows.ytmContents()
      if (!wc || wc.isDestroyed() || !pageEnabled()) return
      const page: PageLyrics = {
        key: payload.key,
        status: payload.status,
        source: payload.source,
        title: payload.title,
        artist: payload.artist,
        art: sanitizeImageUrl(store.getState().artworkUrl),
        offset: payload.key ? offsets.get(payload.key) : 0,
        lines: payload.status === 'synced' ? prepareLines(payload.lines) : payload.lines
      }
      execInPage(wc, `window.__ytmdBL && window.__ytmdBL.setLyrics(${JSON.stringify(page)});`)
    }

    const pushConfig = (): void => {
      const wc = windows.ytmContents()
      if (!wc || wc.isDestroyed()) return
      execInPage(wc, `window.__ytmdBL && window.__ytmdBL.setConfig(${JSON.stringify(buildPageConfig(ctx.settings.get()))});`)
    }

    // An injection is async (CSS first): one that finishes after the plugin stopped, after the page UI was turned off or
    // after a newer injection started must neither re-create the UI nor keep its stylesheet (a stray duplicate).
    let stopped = false
    let injectGen = 0

    const removePage = async (): Promise<void> => {
      injectGen++
      const wc = windows.ytmContents()
      if (!wc || wc.isDestroyed()) return
      if (cssKey) await wc.removeInsertedCSS(cssKey).catch(() => undefined)
      cssKey = null
      execInPage(wc, 'window.__ytmdBL && window.__ytmdBL.destroy();')
    }

    const injectPage = (): void => {
      const wc = windows.ytmContents()
      if (!wc || wc.isDestroyed()) return
      if (!pageEnabled()) {
        void removePage()
        return
      }
      // Inserted CSS and the page script die with each full page load; a settings change re-runs this too.
      const previous = cssKey
      cssKey = null
      const gen = ++injectGen
      const done = (key: string | null): void => {
        if (stopped || gen !== injectGen || wc.isDestroyed()) {
          if (key && !wc.isDestroyed()) void wc.removeInsertedCSS(key).catch(() => undefined)
          return
        }
        cssKey = key
        execInPage(wc, bridgeSource())
        pushConfig()
        pushPage()
      }
      void (async () => {
        if (previous) await wc.removeInsertedCSS(previous).catch(() => undefined)
        done(await wc.insertCSS(BETTER_LYRICS_CSS).catch(() => null))
      })()
    }

    const publish = (payload: LyricsPayload): void => {
      setLyrics(payload, windows)
      pushPage(payload)
    }

    const applyWindowSettings = (): void => {
      const s = ctx.settings.get()
      windows.setLyricsMode(s.mode === 'full' || s.cinema ? 'full' : 'panel')
    }

    const fetchYtm = async (videoId: string): Promise<YtmLyrics> => {
      const none: YtmLyrics = { timed: [], plain: null }
      const wc = windows.ytmContents()
      if (!wc || !VIDEO_ID.test(videoId) || !ctx.settings.get().fallbackYtm) return none
      try {
        const raw = await wc.executeJavaScript(`(${ytmLyricsFetcher.toString()})(${JSON.stringify(videoId)})`, true)
        return sanitizeYtmResult(raw)
      } catch {
        return none
      }
    }

    /** Key of the track the player is on right now ('' = nothing that has lyrics). */
    const liveKey = (): string => {
      const s = store.getState()
      return !s.hasTrack || !s.title || s.isAd ? '' : trackKey(s.artist, s.title, s.album)
    }

    /**
     * The track changed: whatever is on screen belongs to the previous song, so it goes NOW (a clean "finding lyrics",
     * or the idle message when nothing is playing), and every lookup still in flight is cancelled by bumping the
     * ticket. Without this the old lyrics stayed up through the 600 ms settle and the whole lookup (the cover arriving
     * re-pushed them into the page), and a slow answer for the previous song could still be published over the new one.
     */
    const invalidate = (): void => {
      ticket++
      currentKey = '' // the next load() looks the (new) track up instead of treating it as "already shown"
      publish(liveKey() ? { status: 'loading', source: '', key: '', title: '', artist: '', lines: [] } : IDLE_LYRICS)
    }

    const load = async (): Promise<void> => {
      const s = store.getState()
      if (!s.hasTrack || !s.title || s.isAd) {
        ticket++ // an answer still on its way belongs to a song that is no longer playing
        currentKey = ''
        publish(IDLE_LYRICS)
        return
      }
      const key = trackKey(s.artist, s.title, s.album)
      if (key === currentKey) {
        pushPage() // same track (e.g. a metadata refresh): make sure the page shows it, not "finding lyrics"
        return
      }
      currentKey = key
      const mine = ++ticket
      const base = { key, title: cleanTitle(s.title), artist: s.artist }

      const cached = cache.get(key)
      if (cached) {
        publish({ ...base, status: cached.status, source: 'cache', lines: cached.lines })
        return
      }

      publish({ ...base, status: 'loading', source: '', lines: [] })
      let synced: LyricLine[] = []
      let plain: LyricLine[] = []
      let offline = false
      try {
        const result = await fetchLrclib(
          { title: s.title, artist: s.artist, album: s.album, duration: s.duration },
          (url, init) => net.fetch(url, init),
          `YTMDesktop/${app.getVersion()}`
        )
        if (result) {
          synced = result.synced
          plain = result.plain
        }
      } catch (err) {
        offline = true
        ctx.log('LRCLIB lookup failed', err instanceof Error ? err.message : err)
      }
      if (mine !== ticket || key !== liveKey()) return // track changed while we were waiting

      if (synced.length > 0) {
        cache.set(key, { status: 'synced', source: 'lrclib', lines: synced })
        publish({ ...base, status: 'synced', source: 'lrclib', lines: synced })
        return
      }

      // LRCLIB has no synced match: YouTube Music's own lyrics (timed first, then static text).
      const ytm = await fetchYtm(s.videoId)
      if (mine !== ticket || key !== liveKey()) return
      if (ytm.timed.length > 0) {
        cache.set(key, { status: 'synced', source: 'ytm', lines: ytm.timed })
        publish({ ...base, status: 'synced', source: 'ytm', lines: ytm.timed })
        return
      }
      let source: 'ytm' | 'lrclib' = 'ytm'
      let lines: LyricLine[] = ytm.plain ? plainToLines(ytm.plain) : []
      if (lines.length === 0 && plain.length > 0) {
        lines = plain
        source = 'lrclib'
      }
      if (lines.length > 0) {
        cache.set(key, { status: 'plain', source, lines })
        publish({ ...base, status: 'plain', source, lines })
      } else if (offline) {
        currentKey = '' // transient failure: try again on the next change, don't cache
        publish({ ...base, status: 'offline', source: '', lines: [] })
      } else {
        cache.set(key, { status: 'none', source: 'lrclib', lines: [] })
        publish({ ...base, status: 'none', source: '', lines: [] })
      }
    }

    const schedule = (): void => {
      if (debounce) clearTimeout(debounce)
      debounce = setTimeout(() => void load(), 600)
    }

    let lastVideoId = store.getState().videoId
    const unsubscribe = store.onChange(({ state, changed }) => {
      const identity = changed.some((k) => k === 'videoId' || k === 'title' || k === 'artist' || k === 'album' || k === 'hasTrack' || k === 'isAd')
      if (identity) {
        const videoChanged = state.videoId !== lastVideoId
        lastVideoId = state.videoId
        // A new video, or metadata that now names a different song than the one shown: drop the old lyrics at once.
        if (videoChanged || liveKey() !== currentKey) invalidate()
      }
      if (changed.some((k) => k === 'videoId' || k === 'title' || k === 'artist' || k === 'album' || k === 'hasTrack' || k === 'isAd')) schedule()
      // The cover often arrives a moment after the title: refresh the backdrop.
      else if (changed.includes('artworkUrl')) pushPage()
    })

    const stopRelay = attachLyricsPageRelay(
      () => windows.ytmContents(),
      (message) => {
        if (message.type === 'offset') offsets.set(message.key, message.offset)
        else ctx.settings.set({ betterMode: message.value })
      }
    )

    const inPage = (code: string): void => {
      const wc = windows.ytmContents()
      if (wc && !wc.isDestroyed()) execInPage(wc, code)
    }

    /** Puts the current song's lyrics on the clipboard: LRC when synced, bare lines when not. */
    const copyLyrics = async (): Promise<void> => {
      const { status, key, lines } = getLyrics()
      // Only finished lyrics that belong to the song playing NOW: never a previous song's while the next one loads.
      const current = (status === 'synced' || status === 'plain') && key === liveKey()
      // Nothing to copy: leave the clipboard alone and say so with a system notification (where supported).
      if (!current || !lines.some((l) => l.text.trim())) {
        if (Notification.isSupported()) new Notification({ title: 'No lyrics to copy', body: 'This song has no loaded lyrics.', silent: true }).show()
        return
      }
      // Plain lyrics carry time -1, so they are joined as text instead of getting invented timestamps.
      const text = status === 'synced' ? toLrc(lines) : lines.map((l) => l.text).join('\n')
      // The write is asynchronous and can be refused by the OS: log that instead of leaving a rejection unhandled.
      await Promise.resolve(clipboard.writeText(text)).catch((err) => ctx.log('copying lyrics failed', err))
    }

    ctx.registerCommands([
      // Palette entry for the copy action above; copyLyrics handles its own write failure.
      { id: 'lyrics:copy', group: 'Lyrics', title: 'Lyrics: copy to clipboard', keywords: 'copy lrc text export', run: () => void copyLyrics() },
      { id: 'lyrics:toggle', group: 'Lyrics', title: 'Lyrics: show / hide side panel', keywords: 'words karaoke', run: () => windows.toggleLyrics() },
      { id: 'lyrics:full', group: 'Lyrics', title: 'Lyrics: full window', run: () => { ctx.settings.set({ mode: 'full', cinema: false }); windows.openLyrics() } },
      { id: 'lyrics:panel', group: 'Lyrics', title: 'Lyrics: side panel', run: () => { ctx.settings.set({ mode: 'panel', cinema: false }); windows.openLyrics() } },
      { id: 'lyrics:cinema', group: 'Lyrics', title: 'Lyrics: cinema mode', keywords: 'ambient', run: () => { ctx.settings.set({ cinema: true }); windows.openLyrics() } },
      { id: 'lyrics:theater', group: 'Lyrics', title: 'Lyrics: theater mode (in YouTube Music)', keywords: 'fullscreen better lyrics', run: () => inPage('window.__ytmdBL && window.__ytmdBL.toggleTheater();') },
      { id: 'lyrics:better', group: 'Lyrics', title: 'Lyrics: switch Better / native YouTube Music lyrics', keywords: 'toggle', run: () => ctx.settings.set({ betterMode: ctx.settings.get().betterMode === false }) }
    ])

    windows.lyricsEnabled = true
    applyWindowSettings()
    schedule()
    const stopReady = whenYtmSettled(windows, injectPage)
    let previousPageUi = pageEnabled()
    ctx.settings.onChange(() => {
      applyWindowSettings()
      const now = pageEnabled()
      if (now !== previousPageUi) {
        previousPageUi = now
        injectPage()
      } else pushConfig()
    })

    // Palette / Stream Deck / retry: re-run for the current track.
    ctx.onAction(async (actionId) => {
      if (actionId === 'toggle') windows.toggleLyrics()
      if (actionId === 'reload') {
        currentKey = ''
        await load()
      }
    })

    return async () => {
      stopped = true
      ticket++ // a lookup still running must not publish after the plugin has stopped
      unsubscribe()
      stopRelay()
      stopReady()
      if (debounce) clearTimeout(debounce)
      offsets.flush()
      await removePage()
      windows.closeLyrics()
      windows.lyricsEnabled = false
      publish(IDLE_LYRICS)
    }
  }
}
