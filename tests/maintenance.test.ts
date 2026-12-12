import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  CACHE_SOFT_CAP_BYTES,
  DISK_CACHE_BYTES,
  LEGACY_FILES,
  MB,
  MEDIA_CACHE_BYTES,
  STALE_LOG_MS,
  STALE_TMP_MS,
  cacheFootprint,
  cleanUserData,
  dirSize,
  trimCachesIfOversized
} from '../src/main/maintenance'
import { LyricsCache, MAX_CACHE_BYTES, MAX_ENTRIES, MAX_ENTRY_AGE_MS } from '../src/plugins/lyrics/cache'

const root = join(__dirname, '..')
const src = (rel: string): string => readFileSync(join(root, rel), 'utf8')

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ytmd-maint-'))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

/** Writes a file of `bytes` and backdates it by `ageMs`. */
function file(path: string, bytes = 10, ageMs = 0): string {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, Buffer.alloc(bytes, 1))
  if (ageMs) {
    const t = new Date(Date.now() - ageMs)
    utimesSync(path, t, t)
  }
  return path
}

describe('startup cleanup of %APPDATA%\\YTM Desktop', () => {
  it('removes the credential file of the removed device sign-in, wherever it was left', () => {
    for (const name of LEGACY_FILES) file(join(dir, name), 316)
    const report = cleanUserData(dir)
    expect(report.files).toBe(LEGACY_FILES.length)
    for (const name of LEGACY_FILES) expect(existsSync(join(dir, name))).toBe(false)
  })

  it('removes interrupted atomic writes and old logs, and nothing that is in use or current', () => {
    const staleTmp = file(join(dir, 'settings.json.tmp'), 10, STALE_TMP_MS + 60_000)
    const freshTmp = file(join(dir, 'window-state.json.tmp'), 10) // a write that may be happening right now
    const cacheTmp = file(join(dir, 'lyrics-cache', `${'a'.repeat(40)}.json.tmp`), 10, STALE_TMP_MS + 60_000)
    const oldLog = file(join(dir, 'logs', 'main.log'), 10, STALE_LOG_MS + 60_000)
    const oldRootLog = file(join(dir, 'debug.log.old'), 10, STALE_LOG_MS + 60_000)
    const freshLog = file(join(dir, 'logs', 'today.log'), 10)
    const settings = file(join(dir, 'settings.json'), 10, 400 * 24 * 3_600_000) // ancient but real data: never touched
    const lastPlayed = file(join(dir, 'last-played.json'))
    cleanUserData(dir)
    for (const gone of [staleTmp, cacheTmp, oldLog, oldRootLog]) expect(existsSync(gone), gone).toBe(false)
    for (const kept of [freshTmp, freshLog, settings, lastPlayed]) expect(existsSync(kept), kept).toBe(true)
  })

  it('never recurses into Chromium\'s own folders (cookies, storage) and never throws on a missing profile', () => {
    const cookies = file(join(dir, 'Network', 'Cookies.log'), 10, STALE_LOG_MS + 60_000)
    const leveldb = file(join(dir, 'Local Storage', 'leveldb', 'old.log'), 10, STALE_LOG_MS + 60_000)
    cleanUserData(dir)
    expect(existsSync(cookies)).toBe(true)
    expect(existsSync(leveldb)).toBe(true)
    expect(() => cleanUserData(join(dir, 'does-not-exist'))).not.toThrow()
  })

  it('maintenance code can only delete the regenerable caches and our own files (no cookies, storage or settings)', () => {
    const code = src('src/main/maintenance.ts').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
    const clears = [...code.matchAll(/clearStorageData\(\{\s*storages:\s*\[([^\]]*)\]/g)].map((m) => m[1].replace(/['\s]/g, ''))
    expect(clears).toEqual(['cachestorage,shadercache'])
    expect(code).not.toMatch(/cookies|localstorage|indexdb|serviceworkers|settings\.json|clearAuthCache/i)
  })
})

describe('regenerable caches', () => {
  it('measures only the folders that are cheap to rebuild, in both profile roots', async () => {
    file(join(dir, 'Cache', 'a'), 1000)
    file(join(dir, 'Code Cache', 'js', 'b'), 500)
    file(join(dir, 'Partitions', 'ytm', 'Service Worker', 'CacheStorage', 'x', 'c'), 2000)
    file(join(dir, 'Partitions', 'ytm', 'Service Worker', 'Database', 'keep.ldb'), 99_999) // registrations: not a cache
    file(join(dir, 'Local Storage', 'leveldb', 'ls'), 99_999)
    file(join(dir, 'settings.json'), 99_999)
    expect(await dirSize(join(dir, 'Cache'))).toBe(1000)
    expect(await cacheFootprint([dir, join(dir, 'Partitions', 'ytm')])).toBe(3500)
  })

  it('clears the caches of every session once they outgrow the cap, and only then', async () => {
    file(join(dir, 'Partitions', 'ytm', 'Cache', 'big'), 5 * MB)
    const session = () => ({ clearCache: vi.fn(async () => undefined), clearCodeCaches: vi.fn(async () => undefined), clearStorageData: vi.fn(async () => undefined) })
    const a = session()
    const b = session()
    const under = await trimCachesIfOversized(dir, [a, b] as never, 10 * MB)
    expect(under.trimmed).toBe(false)
    expect(a.clearCache).not.toHaveBeenCalled()
    const over = await trimCachesIfOversized(dir, [a, b] as never, 1 * MB)
    expect(over).toMatchObject({ trimmed: true })
    for (const s of [a, b]) {
      expect(s.clearCache).toHaveBeenCalledTimes(1)
      expect(s.clearCodeCaches).toHaveBeenCalledTimes(1)
      expect(s.clearStorageData).toHaveBeenCalledWith({ storages: ['cachestorage', 'shadercache'] }) // never cookies / localStorage / IndexedDB
    }
  })

  it('one failing session does not stop the others', async () => {
    file(join(dir, 'Cache', 'big'), 2 * MB)
    const bad = { clearCache: vi.fn(async () => Promise.reject(new Error('busy'))), clearCodeCaches: vi.fn(), clearStorageData: vi.fn() }
    const good = { clearCache: vi.fn(async () => undefined), clearCodeCaches: vi.fn(async () => undefined), clearStorageData: vi.fn(async () => undefined) }
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    await trimCachesIfOversized(dir, [bad, good] as never, 1 * MB)
    expect(good.clearStorageData).toHaveBeenCalled()
  })

  it('the limits are set before the app is ready, and the soft cap leaves room above the hard HTTP cap', () => {
    const index = src('src/main/index.ts')
    expect(index).toMatch(/appendSwitch\('disk-cache-size', String\(DISK_CACHE_BYTES\)\)/)
    expect(index).toMatch(/appendSwitch\('media-cache-size', String\(MEDIA_CACHE_BYTES\)\)/)
    expect(index.indexOf("appendSwitch('disk-cache-size'")).toBeLessThan(index.indexOf('await app.whenReady()'))
    expect(index).toMatch(/cleanUserData\(userData\)/)
    expect(index).toMatch(/trimCachesIfOversized\(userData,/)
    expect(DISK_CACHE_BYTES).toBeLessThanOrEqual(256 * MB)
    expect(MEDIA_CACHE_BYTES).toBeLessThanOrEqual(64 * MB)
    expect(CACHE_SOFT_CAP_BYTES).toBeGreaterThan(DISK_CACHE_BYTES)
  })
})

describe('lyrics cache stays small', () => {
  const key = (n: number): string => n.toString(16).padStart(40, '0')
  const entryPath = (n: number): string => join(dir, 'lyrics', `${key(n)}.json`)
  const entriesLeft = (n: number): number[] => Array.from({ length: n }, (_, i) => i).filter((i) => existsSync(entryPath(i)))

  it('drops entries that were not used for half a year, and interrupted writes', () => {
    file(entryPath(1), 100, MAX_ENTRY_AGE_MS + 86_400_000)
    file(entryPath(2), 100, 3 * 86_400_000)
    const tmp = file(join(dir, 'lyrics', `${key(3)}.json.tmp`), 100, STALE_TMP_MS + 60_000)
    new LyricsCache(join(dir, 'lyrics'))
    expect(existsSync(entryPath(1))).toBe(false)
    expect(existsSync(entryPath(2))).toBe(true)
    expect(existsSync(tmp)).toBe(false)
  })

  it('keeps the newest entries within the byte cap', () => {
    const each = Math.floor(MAX_CACHE_BYTES / 3) + 1 // three do not fit, two do
    for (let i = 0; i < 4; i++) file(entryPath(i), each, (4 - i) * 3_600_000) // 3 is the newest
    new LyricsCache(join(dir, 'lyrics'))
    expect(entriesLeft(4)).toEqual([2, 3])
  })

  it('still enforces the entry-count cap', () => {
    for (let i = 0; i < MAX_ENTRIES + 5; i++) file(entryPath(i), 10, (MAX_ENTRIES + 5 - i) * 1000)
    new LyricsCache(join(dir, 'lyrics'))
    expect(entriesLeft(MAX_ENTRIES + 5)).toHaveLength(MAX_ENTRIES)
    expect(existsSync(entryPath(0))).toBe(false) // the oldest went first
  })
})

describe('packaging and update configuration', () => {
  const yml = src('electron-builder.yml')

  it('does not set publisherName while the builds are unsigned (electron-updater would reject every update)', () => {
    expect(yml).not.toMatch(/^\s*publisherName:/m)
    expect(yml).toMatch(/forceCodeSigning: false/)
  })

  it('updates come from the project\'s GitHub releases, and the installers have the names the fallback URLs use', () => {
    expect(yml).toMatch(/provider: github\s+owner: Sharkjpg\s+repo: YTM/)
    expect(yml).toMatch(/artifactName: YTM-Desktop-Setup-\$\{version\}\.\$\{ext\}/)
    expect(yml).toMatch(/artifactName: YTM-Desktop-Portable-\$\{version\}\.\$\{ext\}/)
  })

  it('ships no sourcemaps, typings, markdown or dependency test folders, and one locale', () => {
    for (const rule of ["'!**/*.map'", "'!**/*.d.ts'", "'!**/*.md'", "'!node_modules/**/*.{ts,tsx,mts,cts,flow}'"]) expect(yml).toContain(rule)
    expect(yml).toMatch(/electronLanguages:\s*\n\s*- en-US/)
  })

  it('the updater channels take no arguments and the renderer can never pass a URL', () => {
    const ipc = src('src/main/ipc.ts')
    expect(ipc).toContain('handle(IPC.updatesDownload, () => updater.download())')
    expect(ipc).toContain('handle(IPC.updatesInstall, () => updater.install())')
    expect(ipc).toContain('handle(IPC.updatesOpenInstaller, () => updater.openInstaller())')
    const preload = src('src/preload/shell.ts')
    expect(preload).toContain('openInstaller: () => ipcRenderer.invoke(IPC.updatesOpenInstaller)')
    expect(preload).toContain('download: () => ipcRenderer.invoke(IPC.updatesDownload)')
  })

  it('the updater only opens URLs through openExternalSafe and never passes a renderer value to the network', () => {
    const updater = src('src/main/updater.ts')
    expect(updater).toContain("import { openExternalSafe } from './security/external'")
    expect(updater).not.toMatch(/shell\.openExternal/)
    expect(updater).toMatch(/net\.fetch\(LATEST_RELEASE_API,/)
  })

  it('the Windows runtime is trimmed, never grown, by the build config', () => {
    expect(src('package.json')).toMatch(/"electron-updater"/)
    expect(yml).toMatch(/compression: maximum/)
  })
})
