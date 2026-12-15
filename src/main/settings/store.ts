import { copyFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { GeneralSettings, SettingValue } from '../../shared/types'
import type { SecretBox } from '../security/secret-box'
import { SETTINGS_VERSION, migrateSettings } from './migrate'
import { decryptValue, encryptValue, isEncrypted } from './secrets'
import type { SecretKeys } from './secrets'

export interface PluginSettingsRecord {
  enabled?: boolean
  settings?: Record<string, SettingValue>
}

export interface AppSettings {
  version: number
  general: GeneralSettings
  plugins: Record<string, PluginSettingsRecord>
}

export const DEFAULT_GENERAL: GeneralSettings = {
  mediaKeys: 'native',
  launchAtLogin: false,
  checkForUpdates: true,
  hardwareAcceleration: true,
  blockTelemetry: true
}

function defaults(): AppSettings {
  return { version: SETTINGS_VERSION, general: { ...DEFAULT_GENERAL }, plugins: {} }
}

/** Tiny JSON settings store with atomic writes and a debounced flush. */
export class SettingsStore {
  private data: AppSettings
  private timer: NodeJS.Timeout | null = null
  private box: SecretBox | null = null
  private boxAvailable = false
  /**
   * Ciphertext that could not be decrypted this run (keychain locked or unavailable, other machine), per plugin id and key.
   * Plugins see '' for it, but the file keeps the ciphertext until the user sets a new value, so a keychain that is only
   * unavailable for one run does not erase the secret for good.
   */
  private readonly lockedSecrets = new Map<string, Map<string, string>>()
  private writing: Promise<void> = Promise.resolve()

  /**
   * `secretKeys` names the plugin settings that are secrets (tokens, API keys). They are encrypted with the OS
   * keychain on disk and only exist as plain text in memory once `unlockSecrets` ran (after Electron is ready).
   */
  constructor(
    private readonly filePath: string,
    private readonly secretKeys: SecretKeys = {}
  ) {
    this.data = this.load()
  }

  /**
   * Decrypts stored secrets into memory and re-saves legacy plain-text ones encrypted. Must be awaited once after
   * `app.whenReady()` and before plugins start. If the OS cannot encrypt, secrets stay as they are (never dropped), and
   * a value that cannot be decrypted reads as '' while its ciphertext stays on disk.
   */
  async unlockSecrets(box: SecretBox): Promise<void> {
    this.box = box
    this.boxAvailable = await box.isAvailable().catch(() => false)
    let migrate = false
    for (const [id, keys] of Object.entries(this.secretKeys)) {
      const settings = this.data.plugins[id]?.settings
      if (!settings) continue
      for (const key of keys) {
        const value = settings[key]
        if (typeof value !== 'string' || value === '') continue
        if (isEncrypted(value)) {
          const plain = this.boxAvailable ? await decryptValue(box, value) : null
          if (plain === null) {
            console.warn(`[settings] could not decrypt ${id}.${key}; it is kept encrypted on disk and unused this run (re-enter it in Settings to replace it)`)
            let locked = this.lockedSecrets.get(id)
            if (!locked) this.lockedSecrets.set(id, (locked = new Map()))
            locked.set(key, value)
            settings[key] = ''
          } else settings[key] = plain
        } else if (this.boxAvailable) migrate = true // legacy plain text: encrypted by the next flush
      }
    }
    if (migrate) this.scheduleSave()
  }

  private load(): AppSettings {
    let raw: unknown
    let text: string
    try {
      text = readFileSync(this.filePath, 'utf8')
    } catch {
      return defaults() // first run: nothing to read
    }
    try {
      // A UTF-8 byte-order mark (added by some editors and PowerShell's Set-Content) is not part of the JSON.
      raw = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text)
    } catch {
      // Unreadable: start fresh, but keep the broken file next to it instead of silently overwriting it on the next save.
      try {
        copyFileSync(this.filePath, this.filePath.replace(/\.json$/, '') + '.unreadable.json')
      } catch {
        /* best effort */
      }
      return defaults()
    }
    const { settings, changed } = migrateSettings(raw)
    const data: AppSettings = {
      version: settings.version,
      general: { ...DEFAULT_GENERAL, ...(settings.general as Partial<GeneralSettings>) },
      plugins: settings.plugins
    }
    if (changed) setTimeout(() => void this.flush(), 0) // persist the upgrade so it runs once
    return data
  }

  getGeneral(): GeneralSettings {
    return { ...this.data.general }
  }

  setGeneral(patch: Partial<GeneralSettings>): GeneralSettings {
    this.data.general = { ...this.data.general, ...patch }
    this.scheduleSave()
    return this.getGeneral()
  }

  getPlugin(id: string): PluginSettingsRecord {
    return this.data.plugins[id] ?? {}
  }

  setPlugin(id: string, patch: PluginSettingsRecord): void {
    const current = this.data.plugins[id] ?? {}
    const locked = this.lockedSecrets.get(id)
    if (locked && patch.settings) {
      for (const key of Object.keys(patch.settings)) locked.delete(key) // a value set now replaces the undecryptable one
      if (locked.size === 0) this.lockedSecrets.delete(id)
    }
    this.data.plugins[id] = {
      enabled: patch.enabled ?? current.enabled,
      settings: { ...(current.settings ?? {}), ...(patch.settings ?? {}) }
    }
    this.scheduleSave()
  }

  /** The last ciphertext written for each secret ("id\0key"), reused while the value is unchanged (and for flushSync). */
  private readonly sealed = new Map<string, { plain: string; enc: string }>()

  /**
   * The data as written to disk: every secret value is replaced by its encrypted form, and a value that could not be
   * decrypted this run is written back as the ciphertext it was read as.
   */
  private async serializable(): Promise<AppSettings> {
    const box = this.box
    if (box && this.boxAvailable) {
      for (let pass = 0; pass < 3; pass++) {
        const missing = this.unsealed()
        if (missing.length === 0) break
        for (const { slot, plain } of missing) this.sealed.set(slot, { plain, enc: await encryptValue(box, plain) })
      }
    } else if (box && Object.keys(this.secretKeys).length) console.warn('[settings] OS encryption unavailable: secrets are saved unencrypted')
    return this.serializeSync() ?? this.data
  }

  /** Plain-text secrets that have no matching ciphertext yet (always empty when the OS cannot encrypt). */
  private unsealed(): { slot: string; plain: string }[] {
    const out: { slot: string; plain: string }[] = []
    if (!this.box || !this.boxAvailable) return out
    for (const [id, keys] of Object.entries(this.secretKeys)) {
      const settings = this.data.plugins[id]?.settings
      if (!settings) continue
      for (const key of keys) {
        const value = settings[key]
        const slot = `${id}\0${key}`
        if (typeof value === 'string' && value !== '' && !isEncrypted(value) && this.sealed.get(slot)?.plain !== value && !this.lockedSecrets.get(id)?.has(key))
          out.push({ slot, plain: value })
      }
    }
    return out
  }

  /** The on-disk form from what is already encrypted; null when a changed secret still needs encrypting. */
  private serializeSync(): AppSettings | null {
    const canEncrypt = !!this.box && this.boxAvailable
    if (!canEncrypt && this.lockedSecrets.size === 0) return this.data
    const plugins: AppSettings['plugins'] = {}
    for (const [id, record] of Object.entries(this.data.plugins)) {
      const keys = this.secretKeys[id] ?? []
      if (!record.settings || keys.length === 0) {
        plugins[id] = record
        continue
      }
      const locked = this.lockedSecrets.get(id)
      const settings = { ...record.settings }
      for (const key of keys) {
        const kept = locked?.get(key)
        if (kept !== undefined) {
          settings[key] = kept
          continue
        }
        const value = settings[key]
        if (!canEncrypt || typeof value !== 'string' || value === '' || isEncrypted(value)) continue
        const sealed = this.sealed.get(`${id}\0${key}`)
        if (sealed?.plain !== value) return null
        settings[key] = sealed.enc
      }
      plugins[id] = { ...record, settings }
    }
    return { ...this.data, plugins }
  }

  private scheduleSave(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => void this.flush(), 300)
  }

  /** Writes the file now. Writes are serialized, so overlapping flushes can never interleave. Resolves once on disk. */
  flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    this.writing = this.writing.then(() => this.write())
    return this.writing
  }

  /**
   * For a session that ends right now (Windows log-off, system shutdown), when an async write may never finish: writes a
   * pending change synchronously. Returns false, writing nothing, when a changed secret still needs encrypting (the async
   * flush then has to do it).
   */
  flushSync(): boolean {
    if (!this.timer) return true // nothing waiting to be written
    const out = this.serializeSync()
    if (!out) return false
    clearTimeout(this.timer)
    this.timer = null
    return this.writeFile(out, `${this.filePath}.sync.tmp`)
  }

  private async write(): Promise<void> {
    try {
      this.writeFile(await this.serializable(), `${this.filePath}.tmp`)
    } catch (err) {
      console.error('[settings] failed to save', err)
    }
  }

  private writeFile(out: AppSettings, tmp: string): boolean {
    try {
      mkdirSync(dirname(this.filePath), { recursive: true })
      writeFileSync(tmp, JSON.stringify(out, null, 2), 'utf8')
      renameSync(tmp, this.filePath)
      return true
    } catch (err) {
      console.error('[settings] failed to save', err)
      return false
    }
  }
}
