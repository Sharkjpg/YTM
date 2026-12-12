import type { PlayerStateStore } from '../main/providers/player-store'
import type { ProviderRegistry } from '../main/providers/registry'
import type { SettingsStore } from '../main/settings/store'
import type { WindowManager } from '../main/windows/window-manager'
import type { PluginInfo, SettingField, SettingValue } from '../shared/types'

/** Lets one plugin read or change another plugin's switches (e.g. the API turning the equalizer on). */
export interface PluginControl {
  list(): PluginInfo[]
  onChanged(cb: (plugins: PluginInfo[]) => void): () => void
  setEnabled(id: string, enabled: boolean): Promise<void>
  setSettings(id: string, patch: Record<string, SettingValue>): void
}

/** Everything a plugin may touch. Plugins never import main internals directly. */
export interface AppServices {
  providers: ProviderRegistry
  store: PlayerStateStore
  windows: WindowManager
  commands: import('../main/commands').CommandRegistry
  settings: SettingsStore
  plugins: PluginControl
  userDataPath: string
  appVersion: string
}

export type PluginSettings = Record<string, SettingValue>

export interface PaletteCommand {
  /** Unique, lowercase `plugin:name` style id. */
  id: string
  title: string
  group: string
  keywords?: string
  run(arg?: string): void | Promise<void>
}

export interface PluginContext {
  services: AppServices
  settings: {
    get(): PluginSettings
    set(patch: PluginSettings): void
    /** Called after settings changed (from the UI or `set`). Auto-removed when the plugin stops. */
    onChange(cb: (next: PluginSettings, prev: PluginSettings) => void): void
  }
  /** Publish live status shown on the plugin card (e.g. port, connected clients). */
  setStatus(status: Record<string, SettingValue>): void
  /** Adds entries to the Ctrl+K command palette; removed automatically when the plugin stops. */
  registerCommands(commands: PaletteCommand[]): void
  /** Handle `action` buttons declared in `fields`. */
  onAction(handler: (actionId: string) => void | Promise<void>): void
  log: (...args: unknown[]) => void
}

export type PluginDisposer = () => void | Promise<void>

/**
 * A self-contained feature module with its own toggle and settings.
 * `start` runs when the plugin is enabled and returns a disposer that is
 * called when it is disabled or the app quits.
 */
export interface PluginDefinition {
  id: string
  name: string
  description: string
  defaultEnabled: boolean
  /** Start after the music page has loaded instead of before it (integrations that are not needed for the first paint). */
  deferStart?: boolean
  defaults: PluginSettings
  fields: SettingField[]
  /** Optional: normalize a validated patch before it is stored (e.g. strip path separators). */
  sanitizePatch?(patch: PluginSettings): PluginSettings
  start(ctx: PluginContext): void | PluginDisposer | Promise<void | PluginDisposer>
}
