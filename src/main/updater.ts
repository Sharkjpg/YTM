import { app, net } from 'electron'

import type { UpdateStatus } from '../shared/types'
import {
  LATEST_RELEASE_API,
  cleanReleaseNotes,
  installerUrl,
  isNewerVersion,
  normalizeVersion,
  parseLatestRelease,
  releasePageUrl
} from '../shared/update'
import type { LatestRelease } from '../shared/update'
import { openExternalSafe } from './security/external'
import { resolveAutoUpdater } from './updater-interop'

export type { UpdateStatus }

/** The slice of electron-updater's AppUpdater this class uses (kept small so tests can stand in for it). */
export interface UpdaterLike {
  autoDownload: boolean
  autoInstallOnAppQuit: boolean
  allowPrerelease: boolean
  allowDowngrade: boolean
  on(event: string, listener: (...args: any[]) => void): unknown // eslint-disable-line @typescript-eslint/no-explicit-any
  checkForUpdates(): Promise<unknown>
  downloadUpdate(): Promise<unknown>
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void
}

export interface UpdateEnv {
  /** The version that is running. */
  version: string
  /** False in a dev run: there is no installer and no update feed to compare with. */
  packaged: boolean
  /** The portable exe: it has no installer to replace, so updates are a browser download. */
  portable: boolean
  /**
   * Linux only: 'appimage' when running from the AppImage (electron-updater replaces it), 'archive' for the tar.gz build,
   * which electron-updater cannot update (it would silently report "up to date"), so it is handled like the portable exe.
   */
  linux?: 'appimage' | 'archive'
}

export interface UpdateDeps {
  env: UpdateEnv
  loadUpdater: () => Promise<UpdaterLike>
  /** Latest published release (portable builds compare against this). null when it cannot be read. */
  fetchLatest: () => Promise<LatestRelease | null>
  openUrl: (url: string) => boolean
  now: () => number
}

async function defaultLoadUpdater(): Promise<UpdaterLike> {
  // electron-updater is CommonJS with lazy getters: depending on how the bundler interops, the
  // instance is on the namespace or on `default`. Accept both.
  const mod = (await import('electron-updater')) as unknown as {
    autoUpdater?: UpdaterLike
    default?: { autoUpdater?: UpdaterLike }
  }
  return resolveAutoUpdater(mod)
}

/** GitHub's public "latest release" document, over https from the main process, bounded in time and size. */
async function defaultFetchLatest(): Promise<LatestRelease | null> {
  const res = await net.fetch(LATEST_RELEASE_API, { headers: { accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(10_000) })
  if (!res.ok) throw new Error(`GitHub answered ${res.status}`)
  const text = await res.text()
  if (text.length > 1_000_000) throw new Error('release answer too large')
  return parseLatestRelease(JSON.parse(text))
}

function defaults(): UpdateDeps {
  return {
    env: {
      version: app.getVersion(),
      packaged: app.isPackaged,
      portable: !!process.env['PORTABLE_EXECUTABLE_FILE'],
      linux: process.platform === 'linux' ? (process.env['APPIMAGE'] ? 'appimage' : 'archive') : undefined
    },
    loadUpdater: defaultLoadUpdater,
    fetchLatest: defaultFetchLatest,
    openUrl: openExternalSafe,
    now: Date.now
  }
}

const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err)).replace(/\s+/g, ' ').slice(0, 160)

/**
 * Updates from GitHub Releases.
 *
 *  - Installed build: `electron-updater` reads `latest.yml` from the release, and verifies the installer's SHA-512 from it.
 *    Nothing is downloaded until the user asks ("Download & install"), so an update never uses bandwidth or disk behind
 *    their back. The Windows builds are unsigned (no `publisherName` in the config), so there is no Authenticode check to
 *    fail; if Windows, an antivirus or the hash check still refuses the update, the status switches to `fallback` and the
 *    UI offers the installer as a normal browser download instead.
 *  - Portable build: cannot replace itself. It compares against the GitHub "latest release" document and offers the new
 *    portable exe as a browser download. The Linux tar.gz build is the same, except that it opens the release page.
 *  - Dev run: unsupported.
 *
 * Every failure (offline, no release yet, rate limit) degrades to a status message; nothing here throws to its callers.
 */
export class UpdateManager {
  private readonly deps: UpdateDeps
  private status: UpdateStatus
  private updater: UpdaterLike | null = null
  private listeners = new Set<(s: UpdateStatus) => void>()
  private busy = false

  constructor(deps?: Partial<UpdateDeps>) {
    this.deps = { ...defaults(), ...deps }
    this.status = { state: 'idle', currentVersion: this.deps.env.version }
  }

  get supported(): boolean {
    return this.deps.env.packaged
  }

  /** Builds that cannot replace themselves: they compare with the latest release and update through the browser. */
  private get manual(): boolean {
    const { env } = this.deps
    return env.portable || env.linux === 'archive'
  }

  /** Where the browser download points for a known version (the asset this build can run, or the release page). */
  private downloadUrl(version: string): string {
    const { env } = this.deps
    if (env.portable) return installerUrl(version, 'portable')
    if (env.linux === 'archive') return releasePageUrl(version)
    if (env.linux === 'appimage') return installerUrl(version, 'appimage')
    return installerUrl(version, 'setup')
  }

  getStatus(): UpdateStatus {
    return this.status
  }

  onStatus(cb: (s: UpdateStatus) => void): () => void {
    this.listeners.add(cb)
    return () => this.listeners.delete(cb)
  }

  private set(next: Omit<UpdateStatus, 'currentVersion' | 'portable'>): void {
    const { env } = this.deps
    this.status = { ...next, currentVersion: env.version, ...(env.portable ? { portable: true } : {}) }
    for (const cb of this.listeners) cb(this.status)
  }

  /** The newer version just found: everything the UI needs to offer it. */
  private found(version: string, notes: string, canInstall: boolean): void {
    this.set({
      state: 'available',
      version,
      notes,
      canInstall,
      checkedAt: this.deps.now(),
      message: canInstall
        ? `Version ${version} is available.`
        : this.deps.env.portable
          ? `Version ${version} is available. This portable build cannot update itself: download the new portable exe.`
          : `Version ${version} is available. This build cannot update itself: download it from the release page.`
    })
  }

  private async wire(): Promise<UpdaterLike> {
    if (this.updater) return this.updater
    const u = await this.deps.loadUpdater()
    u.autoDownload = false // the user decides
    u.autoInstallOnAppQuit = false
    u.allowPrerelease = false
    u.allowDowngrade = false
    u.on('checking-for-update', () => {
      if (this.status.state !== 'downloading') this.set({ state: 'checking', message: 'Checking GitHub Releases…' })
    })
    u.on('update-not-available', () => this.set({ state: 'none', checkedAt: this.deps.now(), message: `You're up to date (v${this.deps.env.version}).` }))
    u.on('update-available', (info: { version?: unknown; releaseNotes?: unknown }) => {
      const version = normalizeVersion(info?.version)
      if (!version || !isNewerVersion(version, this.deps.env.version)) {
        this.set({ state: 'none', checkedAt: this.deps.now(), message: `You're up to date (v${this.deps.env.version}).` })
        return
      }
      this.found(version, cleanReleaseNotes(info.releaseNotes), true)
    })
    u.on('download-progress', (p: { percent?: number }) => {
      const percent = Math.max(0, Math.min(100, Math.round(Number(p?.percent) || 0)))
      this.set({ state: 'downloading', version: this.status.version, notes: this.status.notes, canInstall: true, percent, message: `Downloading v${this.status.version ?? ''}… ${percent}%` })
    })
    u.on('update-downloaded', (info: { version?: unknown }) => {
      const version = normalizeVersion(info?.version) || this.status.version
      this.set({
        state: 'downloaded',
        version,
        notes: this.status.notes,
        canInstall: true,
        checkedAt: this.deps.now(),
        message: `Version ${version} is ready. Restart to install it.`
      })
    })
    u.on('error', (e: unknown) => {
      // Raised during a check, a download or an install. Keep what is known about the update so the fallback can use it.
      this.fail(`Update failed: ${errText(e)}`)
    })
    this.updater = u
    return u
  }

  /** A failure state that still carries the version, so the browser download of the installer stays one click away. */
  private fail(message: string): void {
    const known = this.status.version
    this.set({ state: 'error', message, fallback: true, checkedAt: this.deps.now(), ...(known ? { version: known, notes: this.status.notes } : {}) })
  }

  async check(): Promise<UpdateStatus> {
    const { env } = this.deps
    if (!env.packaged) {
      this.set({ state: 'unsupported', message: 'Updates are only available in installed builds (this is a development run).' })
      return this.status
    }
    if (this.busy || this.status.state === 'downloading') return this.status
    this.busy = true
    try {
      this.set({ state: 'checking', message: 'Checking GitHub Releases…' })
      if (this.manual) {
        const latest = await this.deps.fetchLatest()
        if (latest && isNewerVersion(latest.version, env.version)) this.found(latest.version, latest.notes, false)
        else this.set({ state: 'none', checkedAt: this.deps.now(), message: `You're up to date (v${env.version}).` })
      } else {
        const u = await this.wire()
        await u.checkForUpdates() // the outcome arrives through the events above
        if (this.status.state === 'checking') this.set({ state: 'none', checkedAt: this.deps.now(), message: `You're up to date (v${env.version}).` })
      }
    } catch (err) {
      // Offered even here: an old install whose feed is unreachable can still fetch the installer by hand.
      this.set({ state: 'error', fallback: true, checkedAt: this.deps.now(), message: `Update check failed: ${errText(err)}` })
    } finally {
      this.busy = false
    }
    return this.status
  }

  /** "Download & install": installed builds download in the app; the portable (and Linux tar.gz) build opens the browser. */
  async download(): Promise<UpdateStatus> {
    if (this.status.state !== 'available' || !this.status.version) return this.status
    if (this.manual) {
      this.deps.openUrl(this.downloadUrl(this.status.version))
      return this.status
    }
    const found = { version: this.status.version, notes: this.status.notes }
    try {
      const u = await this.wire()
      this.set({ state: 'downloading', ...found, canInstall: true, percent: 0, message: `Downloading v${found.version}… 0%` })
      await u.downloadUpdate() // progress and completion arrive through the events
    } catch (err) {
      this.fail(`Could not download the update: ${errText(err)}`)
    }
    return this.status
  }

  /** Restarts into the installer. If that cannot even start, the fallback is shown. */
  async install(): Promise<UpdateStatus> {
    if (this.status.state !== 'downloaded') return this.status
    try {
      const u = await this.wire()
      // Silent + relaunch: the NSIS installer is per-user, so no administrator prompt is involved.
      u.quitAndInstall(true, true)
    } catch (err) {
      this.fail(`Could not start the installer: ${errText(err)}`)
    }
    return this.status
  }

  /**
   * The browser fallback: the newest Setup (or Portable, or AppImage) asset; the release page for the Linux tar.gz build.
   * It is always available, whatever the state, so an older install whose updater is blocked by Windows, an antivirus or a
   * proxy can still get the new version in two clicks.
   */
  openInstaller(): boolean {
    const version = this.status.version
    const url = version ? this.downloadUrl(version) : releasePageUrl(undefined)
    return this.deps.openUrl(url)
  }

  /** Quiet startup check. */
  scheduleStartupCheck(enabled: () => boolean, delayMs = 15000): void {
    setTimeout(() => {
      if (enabled()) void this.check()
    }, delayMs).unref()
  }
}
