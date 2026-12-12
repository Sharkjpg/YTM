import { QUICK_ACTIONS } from '../../shared/player-bar'
import { ipcMain } from 'electron'
import type { WebContents } from 'electron'
import { isYtmUrl } from '../../main/session/navigation-guard'
import { execInPage, whenYtmReady } from '../../main/page-injector'
import { IPC } from '../../shared/constants'
import { describeAudioFormat } from '../../shared/themes'
import type { PluginDefinition } from '../types'
import { parsePageAction } from './actions'
import { ENHANCEMENTS_CSS } from './css'
import { playerBarBridge } from './inject'

export const enhancementsPlugin: PluginDefinition = {
  id: 'enhancements',
  name: 'Player Bar Enhancements',
  description:
    'Quick buttons on the player bar (mini player, equalizer, sleep timer, devices), an audio quality badge (e.g. "Opus 251 • ~160kbps") and a compact live "Playing on this PC" status chip. The floating glass bar itself is configured under Theme.',
  defaultEnabled: true,
  defaults: { miniPlayer: true, equalizer: true, sleepTimer: true, devices: true, quickButtons: true, qualityBadge: true, statusPill: true },
  fields: [
    { type: 'boolean', key: 'quickButtons', label: 'Quick buttons on the player bar' },
    { type: 'boolean', key: 'qualityBadge', label: 'Audio quality / codec badge' },
    { type: 'boolean', key: 'statusPill', label: '"Playing on" status chip' }
  ],

  start(ctx) {
    const { windows } = ctx.services
    let cssKey: string | null = null

    let stopped = false
    const actions = (): string[] => {
      const list = ctx.services.plugins.list()
      const prefs = ctx.settings.get()
      return QUICK_ACTIONS.filter(a => prefs[a.key] !== false && a.plugins.some(id => list.some(p => p.id === id && p.enabled))).map(a => a.action)
    }
    const config = (): string => {
      const prefs = ctx.settings.get()
      return JSON.stringify({
        actions: actions(),
        quickButtons: prefs.quickButtons !== false,
        qualityBadge: prefs.qualityBadge !== false,
        statusPill: prefs.statusPill !== false
      })
    }
    let previous = config()

    /** Installs the in-page bridge once (idempotent: a second call only re-applies the config). */
    const install = (wc: WebContents): void => {
      if (stopped || wc.isDestroyed() || !isYtmUrl(wc.getURL())) return
      execInPage(wc, `window.__ytmdBar || (${playerBarBridge.toString()})(${describeAudioFormat.toString()}); window.__ytmdBar && window.__ytmdBar.setConfig(${config()});`)
    }

    // The page decides when it is ready, not us: instead of one injection at a guessed moment, verify (and repair) it
    // at growing intervals after every load. The bridge itself then mounts with a MutationObserver (see inject.ts).
    const VERIFY_AT_MS = [0, 1_500, 4_000, 9_000, 20_000, 45_000]
    let verifyTimers: NodeJS.Timeout[] = []
    const verify = (wc: WebContents): void => {
      verifyTimers.forEach(clearTimeout)
      verifyTimers = VERIFY_AT_MS.map((ms) => setTimeout(() => install(wc), ms))
    }

    let lastNav = 0
    const onInPage = (wc: WebContents) => (_e: unknown, _url: string, isMainFrame: boolean): void => {
      if (!isMainFrame || Date.now() - lastNav < 2_000) return
      lastNav = Date.now()
      install(wc) // a single-page navigation: cheap re-check, no CSS churn
    }
    const wcNow = windows.ytmContents()
    const inPage = wcNow ? onInPage(wcNow) : null
    if (wcNow && inPage) wcNow.on('did-navigate-in-page', inPage)
    const onFinish = (): void => {
      if (wcNow) verify(wcNow)
    }
    if (wcNow) wcNow.on('did-finish-load', onFinish)

    const stopReady = whenYtmReady(windows, (wc) => {
      cssKey = null
      void wc
        .insertCSS(ENHANCEMENTS_CSS)
        .catch(() => null)
        .then((key) => {
          if (stopped) {
            if (key && !wc.isDestroyed()) void wc.removeInsertedCSS(key).catch(() => undefined)
            return
          }
          cssKey = key
          verify(wc)
        })
    })
    const unsubscribe = ctx.services.plugins.onChanged(() => {
      const next = config()
      if (next === previous) return
      previous = next
      const wc = windows.ytmContents()
      if (wc && !wc.isDestroyed() && isYtmUrl(wc.getURL())) execInPage(wc, `window.__ytmdBar && window.__ytmdBar.setConfig(${next});`)
    })

    const onAction = (event: Electron.IpcMainEvent, value: unknown): void => {
      const wc = windows.ytmContents()
      if (!wc || event.sender !== wc || event.senderFrame !== wc.mainFrame) return
      const action = parsePageAction(value)
      if (QUICK_ACTIONS.some(a => a.action === action) && (ctx.settings.get().quickButtons === false || !actions().includes(String(action)))) return
      switch (action) {
        case 'mini-player':
          windows.toggleMini()
          break
        case 'devices':
          windows.openSettings('devices')
          break
        case 'palette':
          windows.openPalette()
          break
        case 'sleep':
          windows.togglePopover('sleep')
          break
        case 'eq':
          windows.togglePopover('eq')
          break
        default:
          break
      }
    }
    ipcMain.on(IPC.ytmAction, onAction)

    return async () => {
      stopped = true
      unsubscribe()
      stopReady()
      verifyTimers.forEach(clearTimeout)
      if (wcNow && !wcNow.isDestroyed()) {
        if (inPage) wcNow.removeListener('did-navigate-in-page', inPage)
        wcNow.removeListener('did-finish-load', onFinish)
      }
      ipcMain.removeListener(IPC.ytmAction, onAction)
      const wc = windows.ytmContents()
      if (wc && !wc.isDestroyed()) {
        if (cssKey) await wc.removeInsertedCSS(cssKey).catch(() => undefined)
        execInPage(wc, 'window.__ytmdBar && window.__ytmdBar.destroy();')
      }
    }
  }
}
