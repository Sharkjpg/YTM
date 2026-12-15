import { app, globalShortcut } from 'electron'
import type { GeneralSettings } from '../../shared/types'
import type { AppServices } from '../../plugins/types'
import { applyLaunchAtLogin } from './launch-at-login'

/**
 * Windows media integration.
 *
 * Native path (default): Chromium's MediaSession service publishes the
 * navigator.mediaSession metadata YouTube Music already sets (title, artist,
 * album art) to the Windows System Media Transport Controls, and routes the
 * hardware media keys back to the page's action handlers. We only have to
 * enable the Chromium features before the app is ready.
 *
 * Fallback (`mediaKeys: 'global'`): register Electron global shortcuts and
 * drive the provider ourselves. Use it if another app swallows the native keys.
 * The two modes are mutually exclusive to avoid double-toggling.
 */
export function enableNativeMediaSession(): void {
  app.commandLine.appendSwitch('enable-features', 'HardwareMediaKeyHandling,MediaSessionService')
}

export function disableNativeMediaKeys(): void {
  // Must run before app 'ready'. Keeps SMTC metadata but stops Chromium from also reacting to the keys.
  app.commandLine.appendSwitch('disable-features', 'HardwareMediaKeyHandling')
}

let registered = false

export function applyGeneralSettings(general: GeneralSettings, services: AppServices): void {
  applyLaunchAtLogin(general.launchAtLogin)

  globalShortcut.unregister('MediaPlayPause')
  globalShortcut.unregister('MediaNextTrack')
  globalShortcut.unregister('MediaPreviousTrack')
  registered = false

  if (general.mediaKeys === 'global') {
    const run = (fn: () => Promise<unknown>) => () => void fn().catch(() => undefined)
    const p = () => services.providers.active()
    registered =
      globalShortcut.register('MediaPlayPause', run(() => p().togglePlay())) &&
      globalShortcut.register('MediaNextTrack', run(() => p().next())) &&
      globalShortcut.register('MediaPreviousTrack', run(() => p().previous()))
    if (!registered) console.warn('[media-keys] could not register global media shortcuts')
  }
}

export function unregisterMediaKeys(): void {
  globalShortcut.unregisterAll()
  registered = false
}
