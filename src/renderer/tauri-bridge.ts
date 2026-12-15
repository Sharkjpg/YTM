import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { version } from '../../package.json'
import type {
  CommandInfo,
  CookieImportResult,
  GeneralSettings,
  LyricsPayload,
  NavState,
  PairPrompt,
  PlayerState,
  PluginInfo,
  PopoverKind,
  ShellApi,
  UpdateStatus
} from '../shared/types'

function subscribe<T>(event: string, cb: (value: T) => void): () => void {
  let unlisten: (() => void) | null = null
  let cancelled = false
  void listen<T>(event, (e) => {
    if (!cancelled) cb(e.payload)
  }).then((fn) => {
    if (cancelled) fn()
    else unlisten = fn
  })
  return () => {
    cancelled = true
    if (unlisten) unlisten()
  }
}

export function installTauriBridge(): void {
  const w = window as unknown as { __TAURI_INTERNALS__?: unknown; ytmd?: ShellApi }
  if (!w.__TAURI_INTERNALS__ || w.ytmd) return

  let vizListeners = 0
  const syncViz = (): void => {
    void invoke('viz_demand', { active: vizListeners > 0 && !document.hidden })
  }
  const api: ShellApi = {
    platform: 'win32',
    versions: { electron: '', chrome: 'WebView2', node: 'Rust' },
    version,
    window: {
      minimize: () => void invoke('win_minimize'),
      toggleMaximize: () => void invoke('win_toggle_maximize'),
      close: () => void invoke('win_close'),
      isMaximized: () => invoke<boolean>('win_is_maximized'),
      onMaximizedChange: (cb) => subscribe<boolean>('win:maximized-changed', cb),
      openSettings: (tab) => void invoke('win_open_settings', { tab: typeof tab === 'string' ? tab : null }),
      closeSettings: () => void invoke('win_close_settings'),
      toggleMiniPlayer: () => void invoke('win_toggle_mini'),
      hideMiniPlayer: () => void invoke('win_hide_mini'),
      setMiniPlayerPinned: (pinned) => void invoke('win_pin_mini', { pinned }),
      setMiniPlayerMode: (mode) => void invoke('win_mini_mode', { mode }),
      onShowTab: (cb) => subscribe<string>('settings:show-tab', cb),
      takeSettingsTab: () => invoke<string | null>('settings_take_tab')
    },
    player: {
      getState: () => invoke<PlayerState>('player_get_state'),
      onState: (cb) => subscribe<PlayerState>('player:state', cb),
      command: (name, arg) => invoke('player_command', { name, arg: arg ?? null })
    },
    plugins: {
      list: () => invoke<PluginInfo[]>('plugins_list'),
      setEnabled: (id, enabled) => invoke('plugins_set_enabled', { id, enabled }),
      setSettings: (id, patch) => invoke('plugins_set_settings', { id, patch }),
      runAction: (id, actionId) => invoke('plugins_run_action', { id, actionId }),
      revealSecret: (id, key) => invoke<string>('plugins_reveal_secret', { id, key }),
      onChanged: (cb) => subscribe<PluginInfo[]>('plugins:changed', cb)
    },
    general: {
      get: () => invoke<GeneralSettings>('general_get'),
      set: (patch) => invoke<GeneralSettings>('general_set', { patch })
    },
    account: {
      signIn: () => invoke('account_sign_in'),
      signOut: () => invoke<boolean>('account_sign_out'),
      clearCache: () => invoke('account_clear_cache'),
      openInBrowser: () => invoke('account_open_browser'),
      importCookies: (text) => invoke<CookieImportResult>('account_import_cookies', { text })
    },
    backup: {
      export: () => invoke<string>('backup_export'),
      import: () => invoke<string>('backup_import')
    },
    nav: {
      back: () => void invoke('nav_back'),
      forward: () => void invoke('nav_forward'),
      getState: () => invoke<NavState>('nav_get'),
      onState: (cb) => subscribe<NavState>('nav:state', cb)
    },
    popover: {
      getKind: () => invoke<PopoverKind | null>('popover_get'),
      onShow: (cb) => subscribe<PopoverKind>('popover:show', cb),
      close: () => void invoke('popover_close'),
      getPairPrompt: () => invoke<PairPrompt | null>('pair_prompt'),
      answerPairing: (id, allow) => void invoke('pair_answer', { id, allow })
    },
    palette: {
      open: () => void invoke('palette_open'),
      list: () => invoke<CommandInfo[]>('palette_list'),
      run: (id, arg) => invoke('palette_run', { id, arg: arg ?? null }),
      close: () => void invoke('palette_close'),
      onShow: (cb) => subscribe<null>('palette:show', () => cb())
    },
    viz: {
      onFrame: (cb) => {
        let active = true
        const off = subscribe<number[]>('viz:frame', cb)
        if (++vizListeners === 1) {
          document.addEventListener('visibilitychange', syncViz)
          syncViz()
        }
        return () => {
          if (!active) return
          active = false
          off()
          if (--vizListeners === 0) {
            document.removeEventListener('visibilitychange', syncViz)
            syncViz()
          }
        }
      }
    },
    lyrics: {
      getCurrent: () => invoke<LyricsPayload>('lyrics_get'),
      onUpdate: (cb) => subscribe<LyricsPayload>('lyrics:update', cb),
      toggle: () => void invoke('lyrics_toggle'),
      close: () => void invoke('lyrics_close')
    },
    appearance: {
      getVars: () => invoke<Record<string, string>>('appearance_get'),
      onVars: (cb) => subscribe<Record<string, string>>('appearance:vars', cb)
    },
    recap: {
      query: async () => null,
      importTakeout: async () => ({ ok: false, message: 'Takeout import is unavailable in the Tauri build.' }),
      close: () => window.close()
    },
    updates: {
      getStatus: () => invoke<UpdateStatus>('updates_get'),
      check: () => invoke<UpdateStatus>('updates_check'),
      download: () => invoke<UpdateStatus>('updates_download'),
      install: () => invoke<UpdateStatus>('updates_install'),
      openInstaller: () => invoke<boolean>('updates_open_installer'),
      onStatus: (cb) => subscribe<UpdateStatus>('updates:status', cb)
    }
  }

  w.ytmd = api

  // WebView2 (Windows) moves the window for `-webkit-app-region: drag` areas by itself. WebKitGTK (Linux) ignores that
  // CSS, so there a press on a drag area that then moves a few pixels starts the window move from here. A plain click or
  // double-click never hands the pointer to the window manager, so the title bar's double-click (maximize) still works.
  if (!/Windows/.test(navigator.userAgent)) {
    let press: { x: number; y: number } | null = null
    window.addEventListener(
      'mousedown',
      (e) => {
        const target = e.target
        press =
          e.button === 0 &&
          target instanceof Element &&
          target.closest('.drag') &&
          !target.closest('.no-drag, button, a, input, select, textarea, [role="slider"]')
            ? { x: e.screenX, y: e.screenY }
            : null
      },
      true
    )
    window.addEventListener(
      'mousemove',
      (e) => {
        if (!press) return
        if (!(e.buttons & 1)) {
          press = null
          return
        }
        if (Math.abs(e.screenX - press.x) + Math.abs(e.screenY - press.y) < 4) return
        press = null
        void invoke('win_start_drag')
      },
      true
    )
    window.addEventListener('mouseup', () => (press = null), true)
  }
}
