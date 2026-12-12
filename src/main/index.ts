import { Menu, app, safeStorage, session } from 'electron'
import { electronSecretBox } from './security/secret-box'
import { join } from 'node:path'
import { APP_NAME, YTM_PARTITION } from '../shared/constants'
import { PluginManager } from '../plugins/manager'
import { builtinPlugins } from '../plugins/registry'
import type { AppServices } from '../plugins/types'
import { registerBuiltinCommands } from './builtin-commands'
import { CommandRegistry } from './commands'
import { registerIpc } from './ipc'
import { DISK_CACHE_BYTES, MEDIA_CACHE_BYTES, cleanUserData, trimCachesIfOversized } from './maintenance'
import { mediaLabelsAllowed } from './security/media-permission'
import { registerAssetProtocol, registerAssetScheme } from './security/protocols'
import { installTelemetryBlocker } from './security/telemetry-block'
import {
  applyGeneralSettings,
  disableNativeMediaKeys,
  enableNativeMediaSession,
  unregisterMediaKeys
} from './media/media-keys'
import { PlayerStateStore } from './providers/player-store'
import { ProviderRegistry } from './providers/registry'
import { YouTubeMusicProvider } from './providers/youtube-music/adapter'
import { WebContentsBridge, attachEditingRelay, attachStateRelay } from './providers/youtube-music/bridge'
import { watchSignIn } from './session/auth-handoff'
import { enableCookiePersistence } from './session/cookie-persistence'
import { applyUserAgentToSession } from './session/user-agent'
import { collectSecretKeys } from './settings/secrets'
import { SettingsStore } from './settings/store'
import { WindowManager } from './windows/window-manager'
import { WindowStateFile } from './windows/window-state'
import { UpdateManager } from './updater'

app.setName(APP_NAME)
if (process.platform === 'win32') app.setAppUserModelId('com.ytmdesktop.app')

// Custom scheme for user background images; must be registered before 'ready'.
registerAssetScheme()

// --- single instance
if (!app.requestSingleInstanceLock()) {
  app.quit()
  process.exit(0)
}

// --- settings are needed before 'ready' (Chromium feature switches)
const userData = app.getPath('userData')
// Settings declared secret by a plugin (API token, scrobbler keys) are encrypted at rest once the app is ready.
const settings = new SettingsStore(join(userData, 'settings.json'), collectSecretKeys(builtinPlugins))
if (settings.getGeneral().mediaKeys === 'global') disableNativeMediaKeys()
else enableNativeMediaSession()

// GPU acceleration can only be switched before 'ready', which is why this is read from the settings file right here and
// why changing it in Settings needs a restart.
if (settings.getGeneral().hardwareAcceleration === false) app.disableHardwareAcceleration()

// (The player used to be exempt from background throttling for good, via two global switches. Throttling is now per
// page and follows playback: see WindowManager.setPlaybackActive. A paused, hidden player costs almost nothing.)
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required')
// Chromium caps its own caches (it evicts old entries by itself) so a profile cannot grow without bound over months of use.
app.commandLine.appendSwitch('disk-cache-size', String(DISK_CACHE_BYTES))
app.commandLine.appendSwitch('media-cache-size', String(MEDIA_CACHE_BYTES))
// Housekeeping of files this app owns (stale temp files, old logs, the credential file of the removed device sign-in).
{
  const cleaned = cleanUserData(userData)
  if (cleaned.files > 0) console.info(`[maintenance] removed ${cleaned.files} stale file(s), ${(cleaned.bytes / 1024).toFixed(1)} KB`)
}
// No automation or debugging-port switches are ever passed (nor Blink "AutomationControlled" tweaks): Google's sign-in refuses browsers that look automated, and navigator.webdriver is already false by default.

// Offline / disconnected integrations (Discord, scrobblers, lyrics, updates) must never surface as unhandled rejections.
process.on('unhandledRejection', (reason) => {
  console.warn('[unhandled rejection]', reason instanceof Error ? reason.message : String(reason))
})

let windows: WindowManager | null = null
let plugins: PluginManager | null = null
let stopRelay: (() => void) | null = null
let stopCookies: (() => void) | null = null
let stopSignInWatch: (() => void) | null = null
let shuttingDown = false

async function bootstrap(): Promise<void> {
  await app.whenReady()
  // No native menu: every window is frameless, and the shortcuts the app needs (Ctrl+K, F5/Ctrl+R, devtools, media
  // keys, the user's own hotkeys) are handled by before-input-event and globalShortcut, not by menu accelerators.
  Menu.setApplicationMenu(null)
  const secretBox = electronSecretBox(safeStorage)
  await settings.unlockSecrets(secretBox)

  // --- sign-in hardening: clean UA on every session we use
  applyUserAgentToSession(session.defaultSession)
  const ytmSession = session.fromPartition(YTM_PARTITION)
  applyUserAgentToSession(ytmSession)
  stopCookies = enableCookiePersistence(ytmSession)
  // YouTube's logging beacons are cancelled on the music view's own session (the default session only hosts this app's UI).
  // The Settings switch is read on every request, so it applies at once.
  installTelemetryBlocker(ytmSession, () => settings.getGeneral().blockTelemetry !== false)

  registerAssetProtocol(userData, [session.defaultSession, ytmSession])

  // Once startup is over: if the regenerable caches (HTTP, code, Service Worker storage) outgrew their budget, clear them.
  // Cookies, local storage and settings are never touched, so you stay signed in.
  setTimeout(() => {
    void trimCachesIfOversized(userData, [session.defaultSession, ytmSession])
      .then((r) => r.trimmed && console.info(`[maintenance] caches were ${(r.before / 1024 / 1024).toFixed(0)} MB: cleared`))
      .catch(() => undefined)
  }, 30_000).unref()

  // Deny every permission request except the few a music site legitimately needs.
  // `media` is special: the page must NEVER be able to open the microphone or camera (a request is always denied).
  // The *check* answers yes only while audio-output names are really needed (see security/media-permission.ts): that is
  // what makes Chromium reveal device labels, and it also keeps the idle player from starting the video-capture service.
  const allowed = new Set(['mediaKeySystem', 'fullscreen', 'clipboard-sanitized-write'])
  ytmSession.setPermissionRequestHandler((_wc, permission, callback) => callback(allowed.has(permission)))
  ytmSession.setPermissionCheckHandler((_wc, permission) => allowed.has(permission) || (permission === 'media' && mediaLabelsAllowed()))
  // Our own UI pages (default session) never need any permission.
  session.defaultSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false))
  session.defaultSession.setPermissionCheckHandler(() => false)

  // Nothing may ever attach a <webview>.
  app.on('web-contents-created', (_e, contents) => {
    contents.on('will-attach-webview', (event) => event.preventDefault())
  })

  // --- core services
  const store = new PlayerStateStore()
  const providers = new ProviderRegistry()
  const stateFile = new WindowStateFile(join(userData, 'window-state.json'))

  const isStateRemembered = (): boolean => {
    const rec = settings.getPlugin('playback-polish')
    if (rec.enabled === false) return false
    return (rec.settings?.rememberWindow ?? true) !== false
  }

  const wm = new WindowManager({ version: app.getVersion(), stateFile, isStateRemembered })
  windows = wm
  // A sign-in cookie appearing (cookie import, finished login) means the loaded page is stale: reload it.
  stopSignInWatch = watchSignIn(ytmSession, (name) => wm.reloadAfterAuth(`session cookie ${name}`))

  const bridge = new WebContentsBridge(() => wm.ytmContents())
  const ytm = new YouTubeMusicProvider(bridge, store)
  providers.register(ytm)
  store.onChange(({ state, changed }) => {
    if (changed.includes('isPlaying')) wm.setPlaybackActive(state.isPlaying)
  })
  const stopState = attachStateRelay(() => wm.ytmContents(), (snapshot) => ytm.handleSnapshot(snapshot))
  const stopEditing = attachEditingRelay(() => wm.ytmContents(), (editing) => (wm.ytmEditing = editing))
  stopRelay = () => {
    stopState()
    stopEditing()
  }

  const services: AppServices = {
    providers,
    store,
    windows: wm,
    commands: new CommandRegistry(),
    settings,
    plugins: {
      list: () => plugins?.list() ?? [],
      onChanged: (cb) => plugins!.onChanged(cb),
      setEnabled: async (id, enabled) => void (await plugins?.setEnabled(id, enabled)),
      setSettings: (id, patch) => plugins?.setSettings(id, patch)
    },
    userDataPath: userData,
    appVersion: app.getVersion()
  }

  plugins = new PluginManager(services, builtinPlugins)
  const updater = new UpdateManager()
  registerBuiltinCommands(services, plugins, updater)
  registerIpc(services, plugins, updater)
  updater.scheduleStartupCheck(() => settings.getGeneral().checkForUpdates)

  // Window + (not yet loaded) YTM view exist; plugins may adjust initialUrl / flags first.
  wm.createMainWindow()
  await plugins.startAll()
  applyGeneralSettings(settings.getGeneral(), services)
  wm.start()
  // Integrations nobody needs for the first paint (Discord, scrobbler, Stream Deck API) start once the page has loaded.
  const startDeferred = (): void => void plugins?.startDeferred().catch((err) => console.warn('[plugins] deferred start failed', err))
  const ytmWc = wm.ytmContents()
  if (ytmWc) {
    let started = false
    const once = (): void => {
      if (started) return
      started = true
      startDeferred()
    }
    ytmWc.once('did-finish-load', () => setTimeout(once, 500).unref())
    setTimeout(once, 10_000).unref() // a page that never finishes loading (offline) must not leave them off
  } else startDeferred()

  app.on('second-instance', () => wm.showMain())
  app.on('activate', () => wm.showMain())
}

app.on('before-quit', (event) => {
  if (windows) windows.quitting = true
  if (shuttingDown) return
  shuttingDown = true
  event.preventDefault()
  void (async () => {
    try {
      await plugins?.stopAll()
      stopRelay?.()
      stopCookies?.()
      stopSignInWatch?.()
      unregisterMediaKeys()
      windows?.flushState()
      await settings.flush()
      await session.fromPartition(YTM_PARTITION).cookies.flushStore()
    } catch (err) {
      console.error('[shutdown]', err)
    } finally {
      app.exit(0)
    }
  })()
})

app.on('window-all-closed', () => {
  app.quit()
})

bootstrap().catch((err) => {
  console.error('[bootstrap] fatal', err)
  app.exit(1)
})
