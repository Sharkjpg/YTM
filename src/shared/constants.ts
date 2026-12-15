export const APP_NAME = 'YTM Desktop'
export const YTM_URL = 'https://music.youtube.com'
export const YTM_PARTITION = 'persist:ytm'
export const TITLEBAR_HEIGHT = 36
export const DEFAULT_API_PORT = 26538

/** The Stream Deck plugin file attached to every GitHub release (the "latest" alias always points at the newest one). */
export const STREAM_DECK_PLUGIN_URL = 'https://github.com/Sharkjpg/YTM/releases/latest/download/com.ytmdesktop.streamdeck.streamDeckPlugin'
export const API_HOST = '127.0.0.1'
export const API_PREFIX = '/api/v1'

export const IPC = {
  // page -> main (YTM view relay)
  ytmState: 'ytm:state',
  ytmEditing: 'ytm:editing',
  ytmLyrics: 'ytm:lyrics',
  ytmAction: 'ytm:action',
  // renderer -> main
  winMinimize: 'win:minimize',
  winToggleMaximize: 'win:toggle-maximize',
  winClose: 'win:close',
  winIsMaximized: 'win:is-maximized',
  winMaximizedChanged: 'win:maximized-changed',
  winOpenSettings: 'win:open-settings',
  winCloseSettings: 'win:close-settings',
  winToggleMini: 'win:toggle-mini',
  winHideMini: 'win:hide-mini',
  winPinMini: 'win:pin-mini',
  winMiniMode: 'win:mini-mode',
  playerGetState: 'player:get-state',
  playerState: 'player:state',
  playerCommand: 'player:command',
  pluginsList: 'plugins:list',
  pluginsSetEnabled: 'plugins:set-enabled',
  pluginsSetSettings: 'plugins:set-settings',
  pluginsRunAction: 'plugins:run-action',
  pluginsRevealSecret: 'plugins:reveal-secret',
  pluginsChanged: 'plugins:changed',
  generalGet: 'general:get',
  generalSet: 'general:set',
  accountSignOut: 'account:sign-out',
  accountClearCache: 'account:clear-cache',
  accountOpenBrowser: 'account:open-browser',
  accountSignIn: 'account:sign-in',
  accountImportCookies: 'account:import-cookies',
  settingsShowTab: 'settings:show-tab',
  settingsTakeTab: 'settings:take-tab',
  updatesGet: 'updates:get',
  updatesCheck: 'updates:check',
  updatesDownload: 'updates:download',
  updatesInstall: 'updates:install',
  updatesOpenInstaller: 'updates:open-installer',
  updatesStatus: 'updates:status',
  backupExport: 'backup:export',
  backupImport: 'backup:import',
  paletteOpen: 'palette:open',
  paletteList: 'palette:list',
  paletteShow: 'palette:show',
  paletteRun: 'palette:run',
  paletteClose: 'palette:close',
  navBack: 'nav:back',
  navForward: 'nav:forward',
  navGet: 'nav:get',
  navState: 'nav:state',
  popoverShow: 'popover:show',
  popoverGet: 'popover:get',
  popoverClose: 'popover:close',
  pairPrompt: 'popover:pair-prompt',
  pairAnswer: 'popover:pair-answer',
  lyricsGet: 'lyrics:get',
  lyricsUpdate: 'lyrics:update',
  lyricsToggle: 'lyrics:toggle',
  lyricsClose: 'lyrics:close',
  appearanceGet: 'appearance:get',
  appearanceVars: 'appearance:vars',
  recapQuery: 'recap:query',
  recapImport: 'recap:import',
  recapClose: 'recap:close'
} as const

/** CustomEvent names used between the main-world bridge and the isolated preload. */
export const PAGE_EVENT_STATE = '__ytmd:state'
export const PAGE_EVENT_LYRICS = '__ytmd:lyrics'
export const PAGE_EVENT_ACTION = '__ytmd:action'
