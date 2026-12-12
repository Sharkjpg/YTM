/**
 * Add-ons that can put a quick button on YouTube Music's bottom player bar. Keep in sync with BAR_ADDONS in
 * src-tauri/src/plugins/player_bar.rs. The "show on bar" switches are settings of the `player-bar` plugin.
 */

export const PLAYER_BAR_PLUGIN = 'player-bar'

export interface BarAddon {
  /** Setting key in the player-bar plugin. */
  key: string
  label: string
  /** Add-on plugins behind the button; it shows when any of them is enabled. */
  plugins: string[]
}

export const BAR_ADDONS: BarAddon[] = [
  { key: 'lyrics', label: 'Lyrics', plugins: ['lyrics'] },
  { key: 'equalizer', label: 'Equalizer & sound', plugins: ['equalizer', 'sound'] },
  { key: 'sleepTimer', label: 'Sleep timer', plugins: ['sleep-timer'] },
  { key: 'miniPlayer', label: 'Mini player', plugins: ['mini-player'] }
]

/** The bar button an add-on plugin feeds, if any. */
export function barAddonOf(pluginId: string): BarAddon | undefined {
  return BAR_ADDONS.find((a) => a.plugins.includes(pluginId))
}

// Electron's lyrics button belongs to the lyrics plugin, not to the quick-action cluster.
export const QUICK_ACTIONS = [
  { key: 'miniPlayer', action: 'mini-player', label: 'Mini player', plugins: ['mini-player'] },
  { key: 'equalizer', action: 'eq', label: 'Equalizer & sound', plugins: ['equalizer', 'sound'] },
  { key: 'sleepTimer', action: 'sleep', label: 'Sleep timer', plugins: ['sleep-timer'] },
  { key: 'devices', action: 'devices', label: 'Devices', plugins: ['other-devices'] }
]
