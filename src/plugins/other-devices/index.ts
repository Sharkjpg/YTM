import { ipcMain } from 'electron'
import { execInPage, whenYtmReady } from '../../main/page-injector'
import { IPC } from '../../shared/constants'
import { RemoteTracker, describeRemote, hintRemote, parseHistory, shouldPoll, toneRemote } from '../../shared/history'
import type { RemoteState } from '../../shared/history'
import { navigateScript, watchEndpoint } from '../../shared/palette'
import { parsePageAction } from '../enhancements/actions'
import type { PluginDefinition } from '../types'
import { fetchHistory } from './inject'
import type { HistoryProbe } from './inject'

const POLL_INTERVAL_MS = 30_000
const CHECK_EVERY_MS = 15_000
/** Coming back to the window refreshes at once, but never more often than this. */
const FOCUS_REFRESH_MS = 8_000
const AUTH_COOKIES = ['SAPISID', '__Secure-1PAPISID', '__Secure-3PAPISID']

export const otherDevicesPlugin: PluginDefinition = {
  id: 'other-devices',
  name: 'Other Devices (phone)',
  description:
    'Detects the last track you played on your phone (or any other device) so you can resume it on this PC with one click, from the player bar chip ("Played on phone: … — Click to play here") or from here. This is not a remote control: YouTube Music has no live "Connect"-style API, so it cannot pause, skip or mirror playback on your phone. It reads your account\'s listening history while this PC is idle or paused and the window is open (about one small request every 30 s and when you come back to the window; nothing while playing here, minimized or in the tray). The result of the last check is shown below.',
  defaultEnabled: true,
  defaults: {},
  fields: [{ type: 'action', key: 'check', label: 'Check now', actionId: 'check' }],

  start(ctx) {
    const { windows, store, commands } = ctx.services
    const tracker = new RemoteTracker()
    let state: RemoteState = { status: 'idle' }
    let lastPollAt = 0
    let polling = false
    let pageReady = false
    let unregister: (() => void) | null = null

    const publish = (next: RemoteState): void => {
      state = next
      const hint = hintRemote(next)
      ctx.setStatus({
        state: describeRemote(next),
        tone: toneRemote(next),
        canContinue: next.status === 'elsewhere' && !!next.item,
        ...(hint ? { hint } : {}),
        ...(next.checkedAt ? { checkedAt: next.checkedAt } : {}),
        ...(next.status === 'error' ? { error: describeRemote(next) } : {})
      })
      // The status chip in the player bar shows it (text only; the page draws it with textContent).
      const wc = windows.ytmContents()
      if (wc && !wc.isDestroyed()) {
        const payload = next.status === 'elsewhere' && next.item ? { title: next.item.title, artist: next.item.artist, playing: next.probablyPlaying === true } : null
        execInPage(wc, `window.__ytmdBar && window.__ytmdBar.setRemote(${JSON.stringify(payload)});`)
      }
      unregister?.()
      unregister = null
      if (next.status === 'elsewhere' && next.item) {
        const item = next.item
        unregister = commands.register([
          { id: 'remote:continue', group: 'Other devices', title: `Continue on this PC: ${item.title}`, keywords: 'phone other device resume here', run: () => continueHere() },
          { id: 'remote:dismiss', group: 'Other devices', title: 'Dismiss the other-device notice', keywords: 'hide phone', run: () => dismiss() }
        ])
      }
    }

    const continueHere = async (): Promise<void> => {
      const item = state.item
      const endpoint = item ? watchEndpoint(item.videoId) : null
      const wc = windows.ytmContents()
      if (!endpoint || !wc || wc.isDestroyed()) return
      await wc.executeJavaScript(navigateScript(endpoint), true).catch(() => undefined)
    }

    const dismiss = (): void => {
      if (state.item) tracker.dismiss(state.item.videoId)
      publish({ status: 'idle', checkedAt: Date.now() })
    }

    /**
     * The sign-in cookies the web client hashes into its Authorization header. The page can read most of them itself;
     * the session store is asked as well, so cookies it cannot see (imported / HttpOnly) still authenticate the request.
     */
    const authCookies = async (wc: Electron.WebContents): Promise<Record<string, string>> => {
      const out: Record<string, string> = {}
      try {
        const list = (await wc.session?.cookies?.get({ url: 'https://music.youtube.com' })) ?? []
        for (const c of list) if (AUTH_COOKIES.includes(c.name) && c.value && c.value.length <= 200) out[c.name] = c.value
      } catch {
        // the page's own document.cookie is still tried
      }
      return out
    }

    /** One check. Never throws: a failure is shown in Settings instead of being swallowed. */
    const poll = async (manual = false): Promise<void> => {
      const wc = windows.ytmContents()
      if (polling) return
      if (manual) ctx.setStatus({ state: 'Checking…', tone: 'info', canContinue: false })
      if (!wc || wc.isDestroyed()) return publish({ status: 'error', message: 'the YouTube Music view is not open yet', checkedAt: Date.now() })
      polling = true
      lastPollAt = Date.now()
      try {
        const cookies = await authCookies(wc)
        const result = (await wc.executeJavaScript(`(${fetchHistory.toString()})(${JSON.stringify(cookies)})`, true)) as Partial<HistoryProbe>
        if (result?.notReady === true) {
          lastPollAt = Date.now() - POLL_INTERVAL_MS + 6_000 // the page is just starting: look again shortly, not in 30 s
          return publish({ status: 'error', message: 'YouTube Music is still loading', checkedAt: Date.now() })
        }
        if (result?.loggedIn !== true) return publish({ status: 'signed-out', checkedAt: Date.now() })
        if (result.status === 401 || result.status === 403) {
          const why = result.authed === false ? 'YouTube Music has no readable sign-in cookie; sign in again' : `YouTube refused the request (${result.status}); sign in again`
          return publish({ status: 'error', message: why, checkedAt: Date.now() })
        }
        if (typeof result.status !== 'number' || result.status < 200 || result.status >= 300 || typeof result.body !== 'string' || result.body === '') {
          return publish({ status: 'error', message: `unexpected answer (${String(result.status)})`, checkedAt: Date.now() })
        }
        const items = parseHistory(JSON.parse(result.body))
        // After a launch that restored a track paused, the top entry is often the song already loaded here: that is local.
        const current = store.getState().videoId
        if (current && items[0]?.videoId === current) tracker.noteLocal(current)
        // Nothing parsed at all is not "nothing new": say why (paused / cleared history) instead of looking idle.
        publish(items.length === 0 ? { status: 'empty', checkedAt: Date.now() } : tracker.ingest(items, Date.now()))
      } catch (err) {
        ctx.log('history check failed', err instanceof Error ? err.message : err)
        publish({ status: 'error', message: err instanceof Error ? err.message.slice(0, 120) : 'failed', checkedAt: Date.now() })
      } finally {
        polling = false
      }
    }

    // What this PC played itself must never be reported as "elsewhere".
    const stopStore = store.onChange(({ state: s, changed }) => {
      if (changed.includes('videoId') && s.videoId && s.isPlaying) tracker.noteLocal(s.videoId)
      if (changed.includes('isPlaying') && s.isPlaying && state.status === 'elsewhere') publish({ status: 'idle', checkedAt: Date.now() })
    })
    const initial = store.getState()
    if (initial.videoId) tracker.noteLocal(initial.videoId)

    const stopReady = whenYtmReady(windows, () => {
      pageReady = true
      lastPollAt = Date.now() - POLL_INTERVAL_MS + 4_000 // first look a few seconds after the page is up
    })

    const lookIfDue = (intervalMs: number): void => {
      const win = windows.mainWindow
      const visible = !!win && !win.isDestroyed() && win.isVisible() && !win.isMinimized()
      if (shouldPoll({ enabled: true, windowVisible: visible, localPlaying: store.getState().isPlaying, pageReady, now: Date.now(), lastPollAt, intervalMs })) void poll()
    }

    // A slow check of "should I look now?"; the look itself is one small request. The check only runs while the window is
    // visible: a window hidden in the tray or minimized has no timer at all (shouldPoll would refuse anyway).
    // Paused playback still polls on purpose: noticing a phone that took over is the point of this plugin.
    let timer: NodeJS.Timeout | null = null
    const windowShown = (): boolean => {
      const win = windows.mainWindow
      return !!win && !win.isDestroyed() && win.isVisible() && !win.isMinimized()
    }
    const syncTimer = (): void => {
      if (windowShown()) {
        if (!timer) {
          timer = setInterval(() => lookIfDue(POLL_INTERVAL_MS), CHECK_EVERY_MS)
          timer.unref()
        }
      } else if (timer) {
        clearInterval(timer)
        timer = null
      }
    }
    syncTimer()

    // Coming back to the window (restored from the tray or the taskbar, or just focused) refreshes right away.
    const watchedWindow = windows.mainWindow
    const onBack = (): void => {
      syncTimer()
      lookIfDue(FOCUS_REFRESH_MS)
    }
    const listening = !!watchedWindow && typeof watchedWindow.on === 'function'
    const SHOWN_EVENTS = ['show', 'restore', 'focus'] as const
    const HIDDEN_EVENTS = ['hide', 'minimize'] as const
    if (listening) {
      for (const e of SHOWN_EVENTS) watchedWindow.on(e as 'show', onBack)
      for (const e of HIDDEN_EVENTS) watchedWindow.on(e as 'hide', syncTimer)
    }

    // The chip in the player bar asks to continue / dismiss through the whitelisted action channel.
    const onAction = (event: Electron.IpcMainEvent, value: unknown): void => {
      const wc = windows.ytmContents()
      if (!wc || event.sender !== wc || event.senderFrame !== wc.mainFrame) return
      const action = parsePageAction(value)
      if (action === 'continue-remote') void continueHere()
    }
    ipcMain.on(IPC.ytmAction, onAction)

    ctx.onAction(async (actionId) => {
      if (actionId === 'check') await poll(true)
      else if (actionId === 'continue') {
        if (state.status !== 'elsewhere') await poll(true)
        if (state.status === 'elsewhere') await continueHere()
      } else if (actionId === 'dismiss') dismiss()
    })
    ctx.registerCommands([{ id: 'remote:check', group: 'Other devices', title: 'Check what is playing on other devices', keywords: 'phone refresh history', run: () => poll(true) }])

    ctx.setStatus({ state: 'Waiting for YouTube Music to load…', tone: 'info', canContinue: false })
    return () => {
      if (timer) clearInterval(timer)
      timer = null
      if (listening && !watchedWindow.isDestroyed()) {
        for (const e of SHOWN_EVENTS) watchedWindow.removeListener(e as 'show', onBack)
        for (const e of HIDDEN_EVENTS) watchedWindow.removeListener(e as 'hide', syncTimer)
      }
      stopReady()
      stopStore()
      unregister?.()
      ipcMain.removeListener(IPC.ytmAction, onAction)
      const wc = windows.ytmContents()
      if (wc && !wc.isDestroyed()) execInPage(wc, 'window.__ytmdBar && window.__ytmdBar.setRemote(null);')
    }
  }
}
