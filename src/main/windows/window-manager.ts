import { BrowserWindow, WebContentsView, app, dialog, screen, session } from 'electron'
import type { Rectangle, WebContents } from 'electron'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { IPC, TITLEBAR_HEIGHT, YTM_PARTITION, YTM_URL } from '../../shared/constants'
import { installNavigationGuard, lockdownRenderer } from '../session/navigation-guard'
import { isSignInCookie } from '../session/auth-handoff'
import { applyUserAgentToContents } from '../session/user-agent'
import { openSignInWindow } from '../session/signin-window'
import { PairConsent } from './pair-consent'
import { CrashBudget, RetryBackoff } from './recovery'
import { WindowStateFile, resolveWindowBounds } from './window-state'
import type { DisplayArea, WindowState } from './window-state'
import type { NavState, PairPrompt, PopoverKind } from '../../shared/types'

export interface WindowManagerOptions {
  version: string
  stateFile: WindowStateFile
  /** Whether window position/size should be restored (playback-polish setting). */
  isStateRemembered: () => boolean
}

const BG = '#0b0b0f'

/** Origin + path only: auth URLs can carry tokens in the query string, which must not reach logs. */
function urlForLog(raw: string): string {
  try {
    const u = new URL(raw)
    return u.origin + u.pathname
  } catch {
    return '(unparseable url)'
  }
}
const MINI_SIZES = { compact: { width: 340, height: 110 }, card: { width: 320, height: 430 } } as const

export function loadRenderer(wc: WebContents, route: string): Promise<void> {
  const devUrl = process.env['ELECTRON_RENDERER_URL']
  if (!app.isPackaged && devUrl) return wc.loadURL(`${devUrl}#/${route}`)
  return wc.loadFile(join(__dirname, '../renderer/index.html'), { hash: `/${route}` })
}

export function isTrustedRendererUrl(url: string): boolean {
  const devUrl = process.env['ELECTRON_RENDERER_URL']
  if (!app.isPackaged && devUrl) return url.startsWith(devUrl)
  return url.startsWith('file://')
}

const OFFLINE_PAGE =
  'data:text/html;charset=utf-8,' +
  encodeURIComponent(`<!doctype html><meta charset="utf-8"><title>Offline</title>
<body style="margin:0;height:100vh;display:grid;place-items:center;background:#0b0b0f;color:#e8e8ee;font-family:Segoe UI,system-ui,sans-serif">
<div style="text-align:center"><div style="font-size:42px;margin-bottom:8px">&#9835;</div>
<h2 style="margin:0 0 6px">Can't reach YouTube Music</h2>
<p style="opacity:.6;margin:0">Check your connection. Retrying automatically&hellip;</p></div></body>`)

/** Owns every window/view: main window, the YTM WebContentsView, settings overlay, mini-player. */
export class WindowManager {
  mainWindow: BrowserWindow | null = null
  ytmView: WebContentsView | null = null
  private settingsView: WebContentsView | null = null
  private lyricsView: WebContentsView | null = null
  private paletteView: WebContentsView | null = null
  private popoverView: WebContentsView | null = null
  private recapView: WebContentsView | null = null
  private popoverKind: PopoverKind | null = null
  private lastNav: NavState = { canGoBack: false, canGoForward: false }
  private miniWindow: BrowserWindow | null = null
  private retryTimer: NodeJS.Timeout | null = null
  /** The URL that failed to load while offline, and when it last failed (a focus retries early, but not in a burst). */
  private retryUrl: string | null = null
  private lastLoadFailAt = 0
  private readonly retryBackoff = new RetryBackoff()
  private readonly crashBudget = new CrashBudget()
  private htmlFullscreen = false
  private stateSavers: (() => void)[] = []
  private ownedRenderers = new Set<number>()
  private lyricsListeners = new Set<() => void>()

  /** Plugins may change this before `start()` (e.g. resume-last-song). */
  initialUrl = YTM_URL
  quitting = false
  /** True once the first YTM URL has been requested. */
  hasStarted = false
  closeToTray = false
  /** Start with the main window hidden (tray background mode). */
  startHidden = false
  miniPlayerEnabled = false
  /** Set by the lyrics plugin. */
  lyricsEnabled = false
  lyricsMode: 'panel' | 'full' = 'panel'
  /** True while a text field in the YouTube page has focus (so the L hotkey must not fire). */
  ytmEditing = false
  miniPlayerPinned = true
  miniMode: 'compact' | 'card' = 'compact'

  constructor(private readonly options: WindowManagerOptions) {}

  private get preloadShell(): string {
    return join(__dirname, '../preload/shell.js')
  }
  private get preloadRelay(): string {
    return join(__dirname, '../preload/ytm-relay.js')
  }
  private get preloadSignIn(): string {
    return join(__dirname, '../preload/signin.js')
  }

  /** Registers one of OUR React pages: blocks navigation/popups and allows it to talk to IPC. */
  private adopt(wc: WebContents): void {
    lockdownRenderer(wc)
    wc.on('before-input-event', (event, input) => {
      if (this.isPaletteShortcut(input)) {
        this.togglePalette()
        event.preventDefault()
      }
    })
    this.ownedRenderers.add(wc.id)
    wc.once('destroyed', () => this.ownedRenderers.delete(wc.id))
  }

  /** True only for the Settings overlay: the one window allowed to see a secret in clear text. */
  isSettingsSender(wc: WebContents): boolean {
    return !!this.settingsView && this.settingsView.webContents === wc
  }

  /** True when `wc` is one of our own renderer windows/views (never the YouTube page). */
  ownsRenderer(wc: WebContents): boolean {
    return this.ownedRenderers.has(wc.id)
  }

  private isPaletteShortcut(input: Electron.Input): boolean {
    return input.type === 'keyDown' && input.control && !input.shift && !input.alt && input.key.toLowerCase() === 'k'
  }

  private releaseTimers = new Map<string, NodeJS.Timeout>()

  /**
   * Settings, the palette, the popover and the lyrics panel are separate renderer processes, created on first use.
   * Keeping each alive forever after one use costs tens of MB apiece, so a closed one is released after a while
   * (quick reopen stays instant; a long-closed one is recreated on demand).
   */
  private releaseLater(name: 'settings' | 'palette' | 'popover' | 'lyrics' | 'recap', ms = 45_000): void {
    const existing = this.releaseTimers.get(name)
    if (existing) clearTimeout(existing)
    const timer = setTimeout(() => {
      this.releaseTimers.delete(name)
      const slots = { settings: 'settingsView', palette: 'paletteView', popover: 'popoverView', lyrics: 'lyricsView', recap: 'recapView' } as const
      const key = slots[name]
      const view = this[key]
      const win = this.mainWindow
      if (!view) return
      if (win && win.contentView.children.includes(view)) return // opened again in the meantime
      this[key] = null
      if (name === 'popover') this.popoverKind = null
      if (!view.webContents.isDestroyed()) view.webContents.close()
    }, ms)
    timer.unref()
    this.releaseTimers.set(name, timer)
  }

  private keepAlive(name: string): void {
    const t = this.releaseTimers.get(name)
    if (t) clearTimeout(t)
    this.releaseTimers.delete(name)
  }

  private keyHandlers = new Set<(input: Electron.Input) => boolean>()

  /**
   * Registers a handler for key presses in the YouTube Music view. It returns true when it used the key (the page
   * then never sees it). Returns an unsubscribe function.
   */
  addKeyHandler(handler: (input: Electron.Input) => boolean): () => void {
    this.keyHandlers.add(handler)
    return () => this.keyHandlers.delete(handler)
  }

  /**
   * Chromium throttles hidden pages (timers once a second, low priority), which is exactly what a paused, minimized
   * player should get. While audio is playing it must not be throttled. The two global switches that used to disable
   * throttling for the whole app, always, are gone; this is the per-page replacement.
   */
  setPlaybackActive(playing: boolean): void {
    const wc = this.ytmContents()
    if (wc) wc.setBackgroundThrottling(!playing)
  }

  ytmContents(): WebContents | null {
    const wc = this.ytmView?.webContents
    return wc && !wc.isDestroyed() ? wc : null
  }

  private shellPrefs(): Electron.WebPreferences {
    return {
      preload: this.preloadShell,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webviewTag: false,
      additionalArguments: [`--ytmd-version=${this.options.version}`]
    }
  }

  private displays(): { all: DisplayArea[]; primary: DisplayArea } {
    return {
      all: screen.getAllDisplays().map((d) => ({ workArea: d.workArea })),
      primary: { workArea: screen.getPrimaryDisplay().workArea }
    }
  }

  private trackState(win: BrowserWindow, name: string): void {
    const save = (): void => {
      if (win.isDestroyed() || win.isMinimized() || win.isFullScreen()) return
      const b = win.getNormalBounds()
      this.options.stateFile.set(name, { ...b, isMaximized: win.isMaximized() })
    }
    this.stateSavers.push(save)
    // The mini-player is destroyed and recreated: drop its saver so the list does not keep every dead window.
    win.once('closed', () => {
      this.stateSavers = this.stateSavers.filter((s) => s !== save)
    })
    win.on('resize', save)
    win.on('move', save)
    win.on('maximize', save)
    win.on('unmaximize', save)
    win.on('close', save)
  }

  createMainWindow(): BrowserWindow {
    const remembered = this.options.isStateRemembered() ? this.options.stateFile.get('main') : undefined
    const d = this.displays()
    const bounds = resolveWindowBounds(remembered, { width: 1280, height: 800 }, d.all, d.primary)

    const win = new BrowserWindow({
      ...bounds,
      minWidth: 640,
      minHeight: 480,
      frame: false,
      show: false,
      backgroundColor: BG,
      title: 'YTM Desktop',
      icon: join(__dirname, '../../resources/icon.png'),
      webPreferences: this.shellPrefs()
    })
    this.mainWindow = win
    this.adopt(win.webContents)
    void loadRenderer(win.webContents, 'titlebar')

    // --- YouTube Music view (isolated, persistent session partition)
    const view = new WebContentsView({
      webPreferences: {
        partition: YTM_PARTITION,
        preload: this.preloadRelay,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        webviewTag: false,
        autoplayPolicy: 'no-user-gesture-required',
        spellcheck: false
      }
    })
    view.setBackgroundColor(BG)
    this.ytmView = view
    win.contentView.addChildView(view)
    this.wireYtmContents(view.webContents)

    this.layout()
    win.on('resize', () => this.layout())
    win.on('maximize', () => {
      this.layout()
      win.webContents.send(IPC.winMaximizedChanged, true)
    })
    win.on('unmaximize', () => {
      this.layout()
      win.webContents.send(IPC.winMaximizedChanged, false)
    })
    win.on('enter-full-screen', () => this.layout())
    win.on('leave-full-screen', () => this.layout())
    // Windows delivers mouse side buttons and "browser back/forward" keys as app commands.
    win.on('app-command', (_e, command) => {
      if (command === 'browser-backward') this.navBack()
      else if (command === 'browser-forward') this.navForward()
    })

    if (remembered?.isMaximized) win.maximize()
    this.trackState(win, 'main')

    win.once('ready-to-show', () => {
      if (!this.startHidden) win.show()
    })
    // Offline: coming back to the window retries at once instead of waiting out the backoff.
    win.on('show', () => this.retryOfflineNow())
    win.on('focus', () => this.retryOfflineNow())

    win.on('close', (event) => {
      if (!this.quitting && this.closeToTray) {
        event.preventDefault()
        win.hide()
      }
    })
    win.on('closed', () => {
      this.releaseTimers.forEach(clearTimeout)
      this.releaseTimers.clear()
      this.mainWindow = null
      this.ytmView = null
      this.settingsView = null
      this.lyricsView = null
      this.paletteView = null
      this.popoverView = null
      this.recapView = null
      this.popoverKind = null
      if (this.miniWindow && !this.miniWindow.isDestroyed()) this.miniWindow.destroy()
      this.miniWindow = null
    })

    return win
  }

  /** Navigates the YTM view to the initial URL. Call after plugins had a chance to set it. */
  start(): void {
    this.hasStarted = true
    void this.loadYtm(this.initialUrl)
  }

  private wireYtmContents(wc: WebContents): void {
    applyUserAgentToContents(wc)
    // Any Google sign-in navigation of the music view (its "Sign in" button, a redirect) opens the real sign-in window.
    installNavigationGuard(wc, {
      onGoogleAuth: (url) => {
        console.info(`[auth] sign-in requested from the music view (${new URL(url).hostname}); opening the sign-in window`)
        this.openSignIn()
      }
    })

    // The page is a single-page app: history changes arrive as in-page navigations.
    wc.on('did-navigate', (_e, url) => {
      console.info(`[auth] main view navigated: ${urlForLog(url)}`)
      if (!url.startsWith('data:')) {
        // A real page loaded (did-navigate is not raised for a failed load): back online.
        this.retryBackoff.reset()
        this.retryUrl = null
      }
      this.emitNav()
    })
    wc.on('did-navigate-in-page', (_e, _url, isMainFrame) => isMainFrame && this.emitNav())
    wc.on('did-finish-load', () => this.emitNav())

    wc.on('did-fail-load', (_e, code, _desc, url, isMainFrame) => {
      if (!isMainFrame || code === -3 /* aborted */ || url.startsWith('data:')) return
      void wc.loadURL(OFFLINE_PAGE)
      if (this.retryTimer) clearTimeout(this.retryTimer)
      this.retryUrl = url
      this.lastLoadFailAt = Date.now()
      this.retryTimer = setTimeout(() => void this.loadYtm(url), this.retryBackoff.next())
    })

    // A crashed (or killed, or out-of-memory) page would stay blank: load it again, with a capped number of tries.
    wc.on('render-process-gone', (_e, details) => {
      if (details.reason === 'clean-exit' || this.quitting) return
      const delay = this.crashBudget.onCrash()
      const current = wc.isDestroyed() ? '' : wc.getURL()
      const url = current && !current.startsWith('data:') ? current : YTM_URL
      console.error(`[ytm] page renderer gone (${details.reason}, exit ${details.exitCode}); ${delay === null ? 'crashed too often, not reloading' : `reloading in ${delay} ms`}`)
      if (delay === null) return
      setTimeout(() => {
        if (!wc.isDestroyed() && !this.quitting) void this.loadYtm(url)
      }, delay).unref()
    })

    wc.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown') return
      const key = input.key.toLowerCase()
      if (this.isPaletteShortcut(input)) {
        this.togglePalette()
        event.preventDefault()
      } else if (this.keyHandlers.size > 0 && [...this.keyHandlers].some((handle) => handle(input))) {
        // A configurable in-app shortcut (Settings -> Keyboard Shortcuts) consumed the key.
        event.preventDefault()
      } else if (key === 'f12' || (input.control && input.shift && key === 'i')) {
        wc.toggleDevTools()
        event.preventDefault()
      } else if (key === 'f5' || (input.control && key === 'r')) {
        wc.reload()
        event.preventDefault()
      } else if (input.alt && !input.control && !input.shift && key === 'arrowleft' && wc.navigationHistory.canGoBack()) {
        this.navBack()
        event.preventDefault()
      } else if (input.alt && !input.control && !input.shift && key === 'arrowright' && wc.navigationHistory.canGoForward()) {
        this.navForward()
        event.preventDefault()
      }
    })

    wc.on('enter-html-full-screen', () => {
      this.htmlFullscreen = true
      this.mainWindow?.setFullScreen(true)
      this.layout()
    })
    wc.on('leave-html-full-screen', () => {
      this.htmlFullscreen = false
      this.mainWindow?.setFullScreen(false)
      this.layout()
    })
  }

  async loadYtm(url: string, bypassCache = false): Promise<void> {
    const wc = this.ytmContents()
    if (!wc) return
    if (this.retryTimer) {
      clearTimeout(this.retryTimer)
      this.retryTimer = null
    }
    try {
      await wc.loadURL(url, bypassCache ? { extraHeaders: 'pragma: no-cache\ncache-control: no-cache\n' } : undefined)
    } catch {
      /* did-fail-load handler shows the offline page and retries */
    }
  }

  reloadYtm(): void {
    void this.loadYtm(YTM_URL)
  }

  /** While the offline page shows, retry now (the user came back to the window), at most once per 5 s. */
  private retryOfflineNow(): void {
    const url = this.retryUrl
    if (!this.retryTimer || !url || Date.now() - this.lastLoadFailAt < 5000) return
    void this.loadYtm(url)
  }

  /** After sign-out: load the music view again from the network, now without a session. */
  reloadSignedOut(): void {
    void this.loadYtm(YTM_URL, true)
  }

  /** Google sign-in in its own window on the music view's session; reloads the music view when it succeeds. */
  openSignIn(): void {
    openSignInWindow({
      // Always the persist:ytm session itself (the music view's own), so cookies land where the player reads them and
      // survive restarts. Looked up by partition, not through the view, so it also works while the view is reloading.
      session: session.fromPartition(YTM_PARTITION),
      parent: this.mainWindow,
      preload: this.preloadSignIn,
      onSignedIn: () => this.reloadAfterAuth('sign-in window'),
      onUnavailable: () => {
        const parent = this.mainWindow && !this.mainWindow.isDestroyed() ? this.mainWindow : null
        const options = {
          type: 'warning' as const,
          title: 'Sign in with Google',
          message: 'Google would not sign you in inside this app.',
          detail:
            'Google blocks some embedded browsers. You can still sign in: use Settings → Account → "Advanced: import cookies instead" with the cookies of a browser where you are already signed in to YouTube Music.',
          buttons: ['Open settings', 'Close'],
          defaultId: 0,
          cancelId: 1
        }
        void (parent ? dialog.showMessageBox(parent, options) : dialog.showMessageBox(options)).then(({ response }) => {
          if (response === 0) this.openSettings('general-signin')
        })
      }
    })
  }

  private authReloadTimer: NodeJS.Timeout | null = null

  /**
   * A sign-in finished: the music page that is showing was rendered signed-out, so load it again from the
   * network with the session cookies. Bursts (a cookie import writes dozens of cookies, and several
   * signals can fire for one login) collapse into a single reload.
   */
  reloadAfterAuth(reason: string): void {
    console.info(`[auth] sign-in detected (${reason}); reloading ${YTM_URL} bypassing cache`)
    if (this.authReloadTimer) clearTimeout(this.authReloadTimer)
    this.authReloadTimer = setTimeout(() => {
      this.authReloadTimer = null
      const wc = this.ytmContents()
      if (!wc) return
      void (async () => {
        await wc.session.cookies.flushStore().catch(() => undefined)
        const cookies = await wc.session.cookies.get({}).catch(() => [])
        const names = cookies.filter(isSignInCookie).map((c) => c.name)
        console.info(`[auth] session cookies before reload: ${cookies.length} total, sign-in cookies: ${names.join(', ') || 'none'}`)
        await this.loadYtm(YTM_URL, true)
        console.info('[auth] music view reloaded after sign-in')
        // Does the page itself consider the user signed in? (A token-only device login leaves this false.)
        await new Promise((r) => setTimeout(r, 1500))
        if (wc.isDestroyed()) return
        const loggedIn = await wc
          .executeJavaScript(`(() => { try { return window.ytcfg.get('LOGGED_IN') } catch { return null } })()`)
          .catch(() => null)
        console.info(`[auth] page LOGGED_IN after reload: ${String(loggedIn)}`)
      })()
    }, 800)
  }

  private contentRect(): Rectangle {
    const win = this.mainWindow
    if (!win) return { x: 0, y: 0, width: 0, height: 0 }
    const [width, height] = win.getContentSize()
    const top = this.htmlFullscreen ? 0 : TITLEBAR_HEIGHT
    return { x: 0, y: top, width, height: Math.max(0, height - top) }
  }

  layout(): void {
    const win = this.mainWindow
    if (!win) return
    const rect = this.contentRect()
    this.ytmView?.setBounds(rect)
    const [width, height] = win.getContentSize()
    const below = { x: 0, y: TITLEBAR_HEIGHT, width, height: Math.max(0, height - TITLEBAR_HEIGHT) }
    this.settingsView?.setBounds(below)
    this.paletteView?.setBounds(below)
    this.popoverView?.setBounds(below)
    this.recapView?.setBounds(below)
    if (this.lyricsView) {
      const panelWidth = Math.min(460, width)
      this.lyricsView.setBounds(this.lyricsMode === 'full' ? below : { ...below, x: width - panelWidth, width: panelWidth })
    }
  }

  // ------------------------------------------------------------ main window
  showMain(): void {
    const win = this.mainWindow
    if (!win) return
    if (win.isMinimized()) win.restore()
    win.show()
    win.focus()
  }

  toggleMainVisibility(): void {
    const win = this.mainWindow
    if (!win) return
    if (win.isVisible() && win.isFocused()) win.hide()
    else this.showMain()
  }

  toggleMaximize(): void {
    const win = this.mainWindow
    if (!win) return
    if (win.isMaximized()) win.unmaximize()
    else win.maximize()
  }

  // ------------------------------------------------------------- navigation
  navState(): NavState {
    const wc = this.ytmContents()
    if (!wc) return { canGoBack: false, canGoForward: false }
    return { canGoBack: wc.navigationHistory.canGoBack(), canGoForward: wc.navigationHistory.canGoForward() }
  }

  private emitNav(): void {
    const next = this.navState()
    if (next.canGoBack === this.lastNav.canGoBack && next.canGoForward === this.lastNav.canGoForward) return
    this.lastNav = next
    this.mainWindow?.webContents.send(IPC.navState, next)
  }

  navBack(): void {
    const wc = this.ytmContents()
    if (wc?.navigationHistory.canGoBack()) wc.navigationHistory.goBack()
  }

  navForward(): void {
    const wc = this.ytmContents()
    if (wc?.navigationHistory.canGoForward()) wc.navigationHistory.goForward()
  }

  // --------------------------------------------------------- settings overlay
  private pendingSettingsTab: string | null = null

  takePendingSettingsTab(): string | null {
    const t = this.pendingSettingsTab
    this.pendingSettingsTab = null
    return t
  }

  openSettings(tab?: string): void {
    const win = this.mainWindow
    if (!win) return
    if (!this.settingsView) {
      const view = new WebContentsView({ webPreferences: this.shellPrefs() })
      view.setBackgroundColor('#00000000')
      this.settingsView = view
      this.adopt(view.webContents)
      void loadRenderer(view.webContents, 'settings')
    }
    this.keepAlive('settings')
    win.contentView.addChildView(this.settingsView) // re-adding moves it to the top
    this.layout()
    this.settingsView.webContents.focus()
    if (tab) {
      const wc = this.settingsView.webContents
      if (wc.isLoading()) {
        this.pendingSettingsTab = tab // the page asks for it once mounted...
        wc.once('did-finish-load', () =>
          setTimeout(() => {
            // ...and if it already mounted before finishing, push it.
            if (this.pendingSettingsTab && !wc.isDestroyed()) wc.send(IPC.settingsShowTab, this.takePendingSettingsTab())
          }, 200)
        )
      } else wc.send(IPC.settingsShowTab, tab)
    }
  }

  closeSettings(): void {
    const win = this.mainWindow
    if (!win || !this.settingsView) return
    win.contentView.removeChildView(this.settingsView)
    this.ytmContents()?.focus()
    this.releaseLater('settings')
  }

  // ------------------------------------------------------------ listening recap
  isRecapOpen(): boolean {
    const win = this.mainWindow
    return !!win && !!this.recapView && win.contentView.children.includes(this.recapView)
  }

  /** True only for the Recap overlay (the one window that may query listening statistics or start a history import). */
  isRecapSender(wc: WebContents): boolean {
    return !!this.recapView && this.recapView.webContents === wc
  }

  /**
   * The Recap dashboard is its own renderer view, created the first time it is opened and released shortly after it is
   * closed again (see releaseLater): while it is closed it costs no memory and no CPU.
   */
  openRecap(): void {
    const win = this.mainWindow
    if (!win) return
    if (!this.recapView) {
      const view = new WebContentsView({ webPreferences: this.shellPrefs() })
      view.setBackgroundColor('#00000000')
      this.recapView = view
      this.adopt(view.webContents)
      void loadRenderer(view.webContents, 'recap')
    }
    this.keepAlive('recap')
    win.contentView.addChildView(this.recapView) // topmost
    this.layout()
    this.recapView.webContents.focus()
  }

  closeRecap(): void {
    const win = this.mainWindow
    if (!win || !this.recapView || !this.isRecapOpen()) return
    win.contentView.removeChildView(this.recapView)
    this.ytmContents()?.focus()
    this.releaseLater('recap')
  }

  toggleRecap(): void {
    if (this.isRecapOpen()) this.closeRecap()
    else this.openRecap()
  }

  // --------------------------------------------------------- command palette
  isPaletteOpen(): boolean {
    const win = this.mainWindow
    return !!win && !!this.paletteView && win.contentView.children.includes(this.paletteView)
  }

  openPalette(): void {
    const win = this.mainWindow
    if (!win) return
    if (!this.paletteView) {
      const view = new WebContentsView({ webPreferences: this.shellPrefs() })
      view.setBackgroundColor('#00000000')
      this.paletteView = view
      this.adopt(view.webContents)
      void loadRenderer(view.webContents, 'palette')
    }
    this.keepAlive('palette')
    win.contentView.addChildView(this.paletteView) // topmost
    this.layout()
    this.paletteView.webContents.focus()
    // Tell the page to reset (clear the query, refresh the list).
    this.paletteView.webContents.send(IPC.paletteShow, null)
  }

  closePalette(): void {
    const win = this.mainWindow
    if (!win || !this.paletteView || !this.isPaletteOpen()) return
    win.contentView.removeChildView(this.paletteView)
    this.ytmContents()?.focus()
    this.releaseLater('palette')
  }

  togglePalette(): void {
    if (this.isPaletteOpen()) this.closePalette()
    else this.openPalette()
  }

  // ------------------------------------------------- equalizer / sleep popover
  isPopoverOpen(): boolean {
    const win = this.mainWindow
    return !!win && !!this.popoverView && win.contentView.children.includes(this.popoverView)
  }

  currentPopoverKind(): PopoverKind | null {
    return this.isPopoverOpen() ? this.popoverKind : null
  }

  /** Opens (or, when the same one is already open, closes) the small Equalizer / Sleep timer panel. */
  togglePopover(kind: PopoverKind): void {
    if (this.isPopoverOpen() && this.popoverKind === kind) this.closePopover()
    else this.openPopover(kind)
  }

  /** True only for the popover overlay (where the pairing confirmation lives). */
  isPopoverSender(wc: WebContents): boolean {
    return !!this.popoverView && this.popoverView.webContents === wc
  }

  currentPairPrompt(): PairPrompt | null {
    return this.isPopoverOpen() && this.popoverKind === 'pair' ? this.consent.current() : null
  }

  /**
   * Asks the user whether a device may pair. Resolves true ONLY when the user presses Allow in the panel; closing it,
   * pressing Esc, clicking outside, or letting it time out all resolve false. Our own page draws the panel (a native
   * message box proved unreliable: on Windows Esc returned the first button), so Deny is the focused default there.
   */
  askPairing(info: { client: string; code: string }, timeoutMs = 60_000): Promise<boolean> {
    return this.consent.ask(info, timeoutMs)
  }

  /** The panel's answer. Only the current request's id counts, so a stale or forged message does nothing. */
  answerPairing(id: unknown, allow: unknown): void {
    this.consent.answer(id, allow)
  }

  private readonly consent = new PairConsent({
    newId: () => randomBytes(8).toString('hex'),
    show: () => {
      if (!this.mainWindow) return this.consent.cancel()
      this.showMain() // the user may have the app in the tray; the question must be seen
      this.openPopover('pair')
    },
    hide: () => {
      if (this.popoverKind === 'pair') this.closePopover()
    }
  })

  openPopover(kind: PopoverKind): void {
    const win = this.mainWindow
    if (!win) return
    if (this.consent.current() && kind !== 'pair') return // an open consent question is never replaced by another panel
    this.popoverKind = kind
    if (!this.popoverView) {
      const view = new WebContentsView({ webPreferences: this.shellPrefs() })
      view.setBackgroundColor('#00000000')
      this.popoverView = view
      this.adopt(view.webContents)
      void loadRenderer(view.webContents, 'popover')
    }
    this.keepAlive('popover')
    win.contentView.addChildView(this.popoverView) // topmost
    this.layout()
    const wc = this.popoverView.webContents
    wc.focus()
    // A loading page asks for the kind itself (popover.getKind); a ready one is told.
    if (!wc.isLoading()) wc.send(IPC.popoverShow, kind)
  }

  closePopover(): void {
    const win = this.mainWindow
    if (this.popoverKind === 'pair') this.consent.cancel() // closing the panel is a denial (cancel hides it, harmlessly again)
    if (!win || !this.popoverView || !this.isPopoverOpen()) return
    win.contentView.removeChildView(this.popoverView)
    this.ytmContents()?.focus()
    this.releaseLater('popover')
  }

  // ----------------------------------------------------------- lyrics overlay
  isLyricsOpen(): boolean {
    const win = this.mainWindow
    return !!win && !!this.lyricsView && win.contentView.children.includes(this.lyricsView)
  }

  /** Notified whenever the lyrics view opens or closes. Returns an unsubscribe function. */
  onLyricsVisibility(cb: () => void): () => void {
    this.lyricsListeners.add(cb)
    return () => this.lyricsListeners.delete(cb)
  }

  private emitLyricsVisibility(): void {
    for (const cb of [...this.lyricsListeners]) cb()
  }

  openLyrics(): void {
    const win = this.mainWindow
    if (!win || !this.lyricsEnabled) return
    if (!this.lyricsView) {
      const view = new WebContentsView({ webPreferences: this.shellPrefs() })
      view.setBackgroundColor('#0b0b0f')
      this.lyricsView = view
      this.adopt(view.webContents)
      void loadRenderer(view.webContents, 'lyrics')
    }
    this.keepAlive('lyrics')
    win.contentView.addChildView(this.lyricsView)
    this.layout()
    this.lyricsView.webContents.focus()
    this.emitLyricsVisibility()
  }

  closeLyrics(): void {
    const win = this.mainWindow
    if (!win || !this.lyricsView) return
    win.contentView.removeChildView(this.lyricsView)
    this.ytmContents()?.focus()
    this.emitLyricsVisibility()
    this.releaseLater('lyrics')
  }

  toggleLyrics(): void {
    if (!this.lyricsEnabled) return
    if (this.isLyricsOpen()) this.closeLyrics()
    else this.openLyrics()
  }

  setLyricsMode(mode: 'panel' | 'full'): void {
    this.lyricsMode = mode
    this.layout()
  }

  // -------------------------------------------------------------- mini-player
  private createMini(): BrowserWindow {
    const remembered = this.options.isStateRemembered() ? this.options.stateFile.get('mini') : undefined
    const d = this.displays()
    const size = MINI_SIZES[this.miniMode]
    const bounds = resolveWindowBounds(
      remembered ? { ...remembered, ...size } : undefined,
      size,
      d.all,
      d.primary
    )
    const win = new BrowserWindow({
      ...bounds,
      ...size,
      frame: false,
      resizable: true,
      minWidth: 300,
      minHeight: 96,
      maximizable: false,
      fullscreenable: false,
      show: false,
      alwaysOnTop: this.miniPlayerPinned,
      backgroundColor: BG,
      title: 'YTM Mini Player',
      icon: join(__dirname, '../../resources/icon.png'),
      webPreferences: this.shellPrefs()
    })
    if (this.miniPlayerPinned) win.setAlwaysOnTop(true, 'floating')
    this.adopt(win.webContents)
    void loadRenderer(win.webContents, 'mini')
    win.once('ready-to-show', () => win.show())
    this.trackState(win, 'mini')
    win.on('close', (event) => {
      if (!this.quitting) {
        event.preventDefault()
        win.hide()
      }
    })
    win.on('closed', () => {
      this.miniWindow = null
    })
    this.miniWindow = win
    return win
  }

  isMiniVisible(): boolean {
    return !!this.miniWindow && !this.miniWindow.isDestroyed() && this.miniWindow.isVisible()
  }

  showMini(): void {
    if (!this.miniPlayerEnabled) return
    const win = this.miniWindow && !this.miniWindow.isDestroyed() ? this.miniWindow : this.createMini()
    win.show()
    win.focus()
  }

  hideMini(): void {
    if (this.miniWindow && !this.miniWindow.isDestroyed()) this.miniWindow.hide()
  }

  toggleMini(): void {
    if (!this.miniPlayerEnabled) return
    if (this.miniWindow && !this.miniWindow.isDestroyed() && this.miniWindow.isVisible()) this.hideMini()
    else this.showMini()
  }

  /** Switches between the compact bar and the square album-art card (the window stays resizable). */
  setMiniMode(mode: 'compact' | 'card'): void {
    this.miniMode = mode
    const win = this.miniWindow
    if (!win || win.isDestroyed()) return
    const { width, height } = MINI_SIZES[mode]
    win.setMinimumSize(mode === 'card' ? 260 : 300, mode === 'card' ? 300 : 96)
    win.setSize(width, height, true)
  }

  setMiniPinned(pinned: boolean): void {
    this.miniPlayerPinned = pinned
    if (this.miniWindow && !this.miniWindow.isDestroyed()) {
      this.miniWindow.setAlwaysOnTop(pinned, pinned ? 'floating' : 'normal')
    }
  }

  destroyMini(): void {
    if (this.miniWindow && !this.miniWindow.isDestroyed()) this.miniWindow.destroy()
    this.miniWindow = null
  }

  /** Position-only updates: only the mini-player and the lyrics view display it, so nobody else is woken for it. */
  broadcastProgress(channel: string, payload: unknown): void {
    const targets: (WebContents | undefined)[] = [this.isLyricsOpen() ? this.lyricsView?.webContents : undefined, this.isMiniVisible() ? this.miniWindow?.webContents : undefined]
    for (const wc of targets) if (wc && !wc.isDestroyed()) wc.send(channel, payload)
  }

  /** Broadcast to every renderer window we own. */
  broadcast(channel: string, payload: unknown): void {
    const targets: (WebContents | undefined)[] = [
      this.mainWindow?.webContents,
      this.settingsView?.webContents,
      this.lyricsView?.webContents,
      this.popoverView?.webContents,
      this.miniWindow?.webContents
    ]
    for (const wc of targets) {
      if (wc && !wc.isDestroyed()) wc.send(channel, payload)
    }
  }

  /** Persist current window bounds immediately (used on shutdown). */
  flushState(): void {
    for (const save of this.stateSavers) save()
    this.options.stateFile.flush()
  }

  savedState(name: string): WindowState | undefined {
    return this.options.stateFile.get(name)
  }
}
