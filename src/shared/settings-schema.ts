/**
 * Structure of the Settings window: the categories, which plugin lives in which, and the search that
 * filters across all of them. Pure, so it is unit-tested and shared by the UI and anything that deep-links.
 */
import type { PluginInfo } from './types'

export type SettingsTabId = 'appearance' | 'addons' | 'playback' | 'lyrics' | 'devices' | 'shortcuts' | 'system' | 'account'

export interface SettingsTab {
  id: SettingsTabId
  label: string
  blurb: string
}

export const SETTINGS_TABS: SettingsTab[] = [
  { id: 'appearance', label: 'Appearance & Theme', blurb: 'Theme mode, accent, player bar, fonts, sidebar and custom CSS.' },
  { id: 'addons', label: 'Add-ons', blurb: 'Turn add-ons on or off, and choose which ones get a button on the bottom player bar.' },
  { id: 'playback', label: 'Playback & Audio', blurb: 'Equalizer, normalizer, speed, transitions, SponsorBlock and sleep timer.' },
  { id: 'lyrics', label: 'Lyrics & Visuals', blurb: 'Better Lyrics and the lyrics view.' },
  { id: 'devices', label: 'Devices & Integrations', blurb: 'Stream Deck, Discord, scrobbling and listening stats.' },
  { id: 'shortcuts', label: 'Keyboard Shortcuts', blurb: 'Global hotkeys that work anywhere, and in-app keys. Click a shortcut, then press the keys.' },
  { id: 'system', label: 'Tray, Window & Startup', blurb: 'Tray, mini player, notifications and startup.' },
  { id: 'account', label: 'Account, Backup & Diagnostics', blurb: 'Sign-in, backup, cache, versions and updates.' }
]

/** Plugin id -> category. Plugins that are not listed land in "system". */
export const PLUGIN_TAB: Record<string, SettingsTabId> = {
  appearance: 'appearance',
  enhancements: 'appearance',
  library: 'appearance',
  equalizer: 'playback',
  sound: 'playback',
  'playback-polish': 'playback',
  sponsorblock: 'playback',
  'sleep-timer': 'playback',
  lyrics: 'lyrics',
  'stream-deck-api': 'devices',
  discord: 'devices',
  scrobbler: 'devices',
  'listening-stats': 'devices',
  'other-devices': 'devices',
  tray: 'system',
  'mini-player': 'system',
  hotkeys: 'shortcuts',
  'app-shortcuts': 'shortcuts',
  notifications: 'system',
  'player-bar': 'addons'
}

/** Display order of plugin cards inside a category. */
const PLUGIN_ORDER = [
  'enhancements',
  'library',
  'sound',
  'equalizer',
  'playback-polish',
  'sleep-timer',
  'sponsorblock',
  'lyrics',
  'stream-deck-api',
  'other-devices',
  'discord',
  'scrobbler',
  'listening-stats',
  'notifications',
  'tray',
  'mini-player'
]

/** Plugins whose settings have a dedicated panel (so they get no generic card): the shortcut plugins and Appearance. */
export const PANEL_PLUGINS: ReadonlySet<string> = new Set(['appearance', 'hotkeys', 'app-shortcuts', 'player-bar'])

export function tabOfPlugin(id: string): SettingsTabId {
  return PLUGIN_TAB[id] ?? 'system'
}

/** Built-in (non-plugin) panels the search can also find. */
export interface PanelDef {
  id: string
  tab: SettingsTabId
  title: string
  keywords: string
}

export const PANELS: PanelDef[] = [
  { id: 'theme', tab: 'appearance', title: 'Theme & look', keywords: 'theme mode dynamic album oled black classic accent color player bar glass docked font scale sidebar hide upgrade samples explore podcasts compact custom css background gradient image blur' },
  { id: 'addons', tab: 'addons', title: 'Add-ons & player bar', keywords: 'addons add-ons plugins extensions enable disable turn on off player bar bottom bar buttons quick lyrics equalizer sleep timer mini player' },
  { id: 'shortcuts', tab: 'shortcuts', title: 'Keyboard shortcuts', keywords: 'hotkeys keybind keys global system-wide in-app record click press conflict reset media keys play pause next previous volume mute like dislike mini player palette seek space search equalizer' },
  { id: 'startup', tab: 'system', title: 'Startup & media keys', keywords: 'launch startup windows login media keys smtc global shortcuts' },
  { id: 'signin', tab: 'account', title: 'Sign in & account', keywords: 'sign in google account cookie curl device code sign out switch account' },
  { id: 'backup', tab: 'account', title: 'Backup & restore', keywords: 'backup export import settings json offsets restore' },
  { id: 'maintenance', tab: 'account', title: 'Cache, updates & versions', keywords: 'cache clear update check version electron chromium diagnostics about' }
]

/** Lowercased, accent-free, whitespace-collapsed text for matching. */
export function normalizeQuery(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
}

/** Every term of the query must appear somewhere in `haystack` (order independent). */
export function matchesQuery(haystack: string, query: string): boolean {
  const q = normalizeQuery(query)
  if (!q) return true
  const h = normalizeQuery(haystack)
  return q.split(' ').every((term) => h.includes(term))
}

function pluginText(p: Pick<PluginInfo, 'name' | 'description' | 'fields'>): string {
  const fields = p.fields.map((f) => `${f.label} ${'description' in f && f.description ? f.description : ''}`).join(' ')
  return `${p.name} ${p.description} ${fields}`
}

function pluginMatches(p: Pick<PluginInfo, 'name' | 'description' | 'fields'>, query: string): boolean {
  return matchesQuery(pluginText(p), query)
}

function panelMatches(panel: PanelDef, query: string): boolean {
  return matchesQuery(`${panel.title} ${panel.keywords}`, query)
}

/** Plugins of one category, in display order (unlisted ones last, stable). */
export function pluginsForTab<T extends Pick<PluginInfo, 'id'>>(plugins: T[], tab: SettingsTabId): T[] {
  const rank = (id: string): number => {
    const i = PLUGIN_ORDER.indexOf(id)
    return i === -1 ? PLUGIN_ORDER.length : i
  }
  return plugins.filter((p) => tabOfPlugin(p.id) === tab && !PANEL_PLUGINS.has(p.id)).sort((a, b) => rank(a.id) - rank(b.id))
}

interface SearchResults<T> {
  plugins: T[]
  panels: PanelDef[]
  /** How many hits each category has (drives the badges in the sidebar). */
  counts: Record<SettingsTabId, number>
}

export function searchSettings<T extends Pick<PluginInfo, 'id' | 'name' | 'description' | 'fields'>>(plugins: T[], query: string): SearchResults<T> {
  const counts = Object.fromEntries(SETTINGS_TABS.map((t) => [t.id, 0])) as Record<SettingsTabId, number>
  const hitPlugins = plugins.filter((p) => !PANEL_PLUGINS.has(p.id) && pluginMatches(p, query))
  const hitPanels = PANELS.filter((p) => panelMatches(p, query))
  const appearance = plugins.find((p) => p.id === 'appearance')
  for (const p of hitPlugins) counts[tabOfPlugin(p.id)]++
  for (const p of hitPanels) counts[p.tab]++
  // The appearance plugin's own settings are the "theme" panel.
  if (appearance && pluginMatches(appearance, query) && !hitPanels.some((p) => p.id === 'theme')) {
    hitPanels.unshift(PANELS[0])
    counts.appearance++
  }
  return { plugins: hitPlugins, panels: hitPanels, counts }
}

/** Maps tab names older builds / main used to the current categories. */
export function resolveTabRequest(request: string | null): { tab: SettingsTabId; signIn: boolean } | null {
  if (!request) return null
  if (request === 'general-signin') return { tab: 'account', signIn: true }
  const legacy: Record<string, SettingsTabId> = { plugins: 'playback', general: 'system', about: 'account' }
  if (request in legacy) return { tab: legacy[request], signIn: false }
  const tab = SETTINGS_TABS.find((t) => t.id === request)
  return tab ? { tab: tab.id, signIn: false } : null
}
