import type { PluginInfo, SettingField, SettingValue } from '../shared/types'
import type { AppServices, PluginContext, PluginDefinition, PluginDisposer, PluginSettings } from './types'

interface Running {
  dispose?: PluginDisposer
  listeners: ((next: PluginSettings, prev: PluginSettings) => void)[]
  commandDisposers: (() => void)[]
  actionHandler?: (actionId: string) => void | Promise<void>
}

/** Coerce a user/IPC-provided value to the type and range declared by the plugin. */
export function sanitizeValue(
  field: SettingField | undefined,
  fallback: SettingValue,
  value: unknown
): SettingValue {
  if (typeof fallback === 'boolean') return Boolean(value)
  if (typeof fallback === 'number') {
    let n = typeof value === 'number' ? value : Number(value)
    if (!Number.isFinite(n)) return fallback
    if (field && (field.type === 'number' || field.type === 'range')) {
      if (field.min !== undefined) n = Math.max(field.min, n)
      if (field.max !== undefined) n = Math.min(field.max, n)
    }
    return n
  }
  const s = typeof value === 'string' ? value : String(value ?? '')
  if (field?.type === 'select' && !field.options.some((o) => o.value === s)) return fallback
  return s
}

export class PluginManager {
  private running = new Map<string, Running>()
  private status = new Map<string, Record<string, SettingValue>>()
  private starting = new Map<string, Promise<void>>()
  private changeListeners = new Set<(plugins: PluginInfo[]) => void>()

  constructor(
    private readonly services: AppServices,
    private readonly definitions: PluginDefinition[]
  ) {}

  onChanged(cb: (plugins: PluginInfo[]) => void): () => void {
    this.changeListeners.add(cb)
    return () => this.changeListeners.delete(cb)
  }

  private emit(): void {
    const list = this.list()
    for (const cb of this.changeListeners) cb(list)
  }

  private def(id: string): PluginDefinition {
    const d = this.definitions.find((p) => p.id === id)
    if (!d) throw new Error(`Unknown plugin: ${id}`)
    return d
  }

  isEnabled(id: string): boolean {
    const def = this.def(id)
    return this.services.settings.getPlugin(id).enabled ?? def.defaultEnabled
  }

  defaultsOf(id: string): PluginSettings {
    return { ...this.def(id).defaults }
  }

  getSettings(id: string): PluginSettings {
    const def = this.def(id)
    return { ...def.defaults, ...(this.services.settings.getPlugin(id).settings ?? {}) }
  }

  list(): PluginInfo[] {
    return this.definitions.map((d) => ({
      id: d.id,
      name: d.name,
      description: d.description,
      enabled: this.isEnabled(d.id),
      settings: this.getSettings(d.id),
      fields: d.fields,
      status: this.status.get(d.id) ?? {}
    }))
  }

  /** Starts every enabled plugin except those marked `deferStart` (see startDeferred). */
  async startAll(): Promise<void> {
    for (const d of this.definitions) {
      if (!d.deferStart && this.isEnabled(d.id)) await this.start(d.id)
    }
    this.emit()
  }

  /** Starts the enabled `deferStart` plugins; called once the music page has loaded. */
  async startDeferred(): Promise<void> {
    for (const d of this.definitions) {
      if (d.deferStart && this.isEnabled(d.id)) await this.start(d.id)
    }
    this.emit()
  }

  private async start(id: string): Promise<void> {
    if (this.running.has(id) || this.starting.has(id)) return this.starting.get(id)
    const def = this.def(id)
    const run: Running = { listeners: [], commandDisposers: [] }
    this.running.set(id, run)

    const ctx: PluginContext = {
      services: this.services,
      settings: {
        get: () => this.getSettings(id),
        set: (patch) => this.setSettings(id, patch),
        onChange: (cb) => run.listeners.push(cb)
      },
      setStatus: (status) => {
        // Plugins publish often (timers, reconnect loops): an unchanged status must not re-send the whole list.
        const prev = this.status.get(id)
        if (prev && JSON.stringify(prev) === JSON.stringify(status)) return
        this.status.set(id, { ...status })
        this.emit()
      },
      registerCommands: (commands) => {
        run.commandDisposers.push(this.services.commands.register(commands.map((c) => ({ ...c, id: c.id }))))
      },
      onAction: (handler) => {
        run.actionHandler = handler
      },
      log: (...args) => console.log(`[plugin:${id}]`, ...args)
    }

    const task = (async () => {
      try {
        const disposer = await def.start(ctx)
        if (typeof disposer === 'function') run.dispose = disposer
      } catch (err) {
        console.error(`[plugin:${id}] failed to start`, err)
        this.status.set(id, { error: err instanceof Error ? err.message : String(err) })
      } finally {
        this.starting.delete(id)
      }
    })()
    this.starting.set(id, task)
    await task
  }

  private async stop(id: string): Promise<void> {
    const run = this.running.get(id)
    if (!run) return
    this.running.delete(id)
    for (const dispose of run.commandDisposers) dispose()
    try {
      await run.dispose?.()
    } catch (err) {
      console.error(`[plugin:${id}] failed to stop`, err)
    }
    this.status.delete(id)
  }

  async setEnabled(id: string, enabled: boolean): Promise<void> {
    this.def(id)
    this.services.settings.setPlugin(id, { enabled })
    if (enabled) await this.start(id)
    else await this.stop(id)
    this.emit()
  }

  setSettings(id: string, patch: Record<string, unknown>): void {
    const def = this.def(id)
    const prev = this.getSettings(id)
    const clean: PluginSettings = {}
    for (const [key, value] of Object.entries(patch)) {
      if (!(key in def.defaults)) continue
      const field = def.fields.find((f) => f.key === key)
      clean[key] = sanitizeValue(field, def.defaults[key], value)
    }
    this.services.settings.setPlugin(id, { settings: def.sanitizePatch ? def.sanitizePatch(clean) : clean })
    const next = this.getSettings(id)
    const run = this.running.get(id)
    if (run) {
      for (const cb of run.listeners) {
        try {
          cb(next, prev)
        } catch (err) {
          console.error(`[plugin:${id}] settings listener failed`, err)
        }
      }
    }
    this.emit()
  }

  async runAction(id: string, actionId: string): Promise<void> {
    await this.running.get(id)?.actionHandler?.(actionId)
  }

  async stopAll(): Promise<void> {
    for (const id of [...this.running.keys()]) await this.stop(id)
  }
}
