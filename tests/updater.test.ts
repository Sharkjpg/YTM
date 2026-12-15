import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: { getVersion: () => '1.0.4', isPackaged: true },
  net: { fetch: vi.fn() },
  shell: { openExternal: vi.fn() }
}))

import { UpdateManager } from '../src/main/updater'
import type { UpdateDeps, UpdaterLike } from '../src/main/updater'
import {
  RELEASES_PAGE,
  cleanReleaseNotes,
  installerUrl,
  isNewerVersion,
  normalizeVersion,
  parseLatestRelease,
  releasePageUrl
} from '../src/shared/update'
import type { UpdateStatus } from '../src/shared/types'

describe('update helpers (pure)', () => {
  it('only accepts plain semver and never lets anything else into a URL', () => {
    expect(normalizeVersion('v1.0.5')).toBe('1.0.5')
    expect(normalizeVersion('1.2.3-beta.1')).toBe('1.2.3-beta.1')
    for (const bad of ['', '1.0', '1.0.5/../../x', '1.0.5?x=1', 'latest', '1.0.5 ', '../1.0.5', 5, null, undefined, '1.0.5#frag', 'javascript:1.0.5'])
      expect(normalizeVersion(bad as unknown)).toBe(bad === '1.0.5 ' ? '1.0.5' : '')
    expect(installerUrl('1.0.5/../../evil', 'setup')).toBe(RELEASES_PAGE)
    expect(releasePageUrl('nope')).toBe(RELEASES_PAGE)
  })

  it('compares versions, with pre-releases before their release', () => {
    expect(isNewerVersion('1.0.5', '1.0.4')).toBe(true)
    expect(isNewerVersion('1.0.10', '1.0.9')).toBe(true)
    expect(isNewerVersion('2.0.0', '1.99.99')).toBe(true)
    expect(isNewerVersion('1.0.4', '1.0.4')).toBe(false)
    expect(isNewerVersion('1.0.3', '1.0.4')).toBe(false)
    expect(isNewerVersion('1.0.5', '1.0.5-beta')).toBe(true)
    expect(isNewerVersion('1.0.5-beta', '1.0.5')).toBe(false)
    expect(isNewerVersion('garbage', '1.0.4')).toBe(false)
  })

  it('builds the exact release asset URLs electron-builder names', () => {
    expect(installerUrl('1.0.5', 'appimage')).toBe('https://github.com/Sharkjpg/YTM/releases/download/v1.0.5/YTM-Desktop-1.0.5-linux-x86_64.AppImage')
    expect(installerUrl('1.0.5', 'setup')).toBe('https://github.com/Sharkjpg/YTM/releases/download/v1.0.5/YTM-Desktop-Setup-1.0.5.exe')
    expect(installerUrl('v1.0.5', 'portable')).toBe('https://github.com/Sharkjpg/YTM/releases/download/v1.0.5/YTM-Desktop-Portable-1.0.5.exe')
    expect(releasePageUrl('1.0.5')).toBe('https://github.com/Sharkjpg/YTM/releases/tag/v1.0.5')
  })

  it('turns release notes into bounded plain text', () => {
    const html = '<h2>What\'s new</h2><ul><li>Faster &amp; smaller</li><li>Fix <b>bug</b></li></ul><script>alert(1)</script><img src=x onerror=alert(1)>'
    const text = cleanReleaseNotes(html)
    expect(text).toContain('Faster & smaller')
    expect(text).toContain('- Fix bug')
    expect(text).not.toMatch(/<|alert|onerror/)
    expect(cleanReleaseNotes('## Changes\n**Bold** [link](https://x.test)')).toBe('Changes\nBold link')
    expect(cleanReleaseNotes([{ version: '1', note: 'one' }, { version: '2', note: 'two' }])).toBe('one\n\ntwo')
    expect(cleanReleaseNotes('x'.repeat(5000)).length).toBeLessThanOrEqual(1501)
    expect(cleanReleaseNotes(undefined)).toBe('')
  })

  it('reads the GitHub latest-release document, ignoring drafts, pre-releases and odd tags', () => {
    expect(parseLatestRelease({ tag_name: 'v1.0.5', body: '## Notes' })).toEqual({ version: '1.0.5', notes: 'Notes' })
    expect(parseLatestRelease({ tag_name: 'v1.0.5', prerelease: true })).toBeNull()
    expect(parseLatestRelease({ tag_name: 'v1.0.5', draft: true })).toBeNull()
    expect(parseLatestRelease({ tag_name: 'nightly' })).toBeNull()
    expect(parseLatestRelease(null)).toBeNull()
  })
})

/** A stand-in for electron-updater that the test drives by hand. */
class FakeUpdater implements UpdaterLike {
  autoDownload = true
  autoInstallOnAppQuit = true
  allowPrerelease = true
  allowDowngrade = true
  handlers = new Map<string, (...a: unknown[]) => void>()
  checkImpl: () => Promise<unknown> = async () => undefined
  downloadImpl: () => Promise<unknown> = async () => undefined
  installed: [boolean | undefined, boolean | undefined][] = []
  installImpl: () => void = () => undefined
  on(event: string, listener: (...a: unknown[]) => void): this {
    this.handlers.set(event, listener)
    return this
  }
  emit(event: string, ...args: unknown[]): void {
    this.handlers.get(event)?.(...args)
  }
  checkForUpdates(): Promise<unknown> {
    return this.checkImpl()
  }
  downloadUpdate(): Promise<unknown> {
    return this.downloadImpl()
  }
  quitAndInstall(silent?: boolean, run?: boolean): void {
    this.installed.push([silent, run])
    this.installImpl()
  }
}

function setup(over: Partial<UpdateDeps> & { portable?: boolean; packaged?: boolean; linux?: 'appimage' | 'archive' } = {}) {
  const updater = new FakeUpdater()
  const opened: string[] = []
  const { portable = false, packaged = true, linux, ...rest } = over
  const mgr = new UpdateManager({
    env: { version: '1.0.4', packaged, portable, linux },
    loadUpdater: async () => updater,
    fetchLatest: async () => null,
    openUrl: (url) => (opened.push(url), true),
    now: () => 1_700_000_000_000,
    ...rest
  })
  const seen: UpdateStatus[] = []
  mgr.onStatus((s) => seen.push(s))
  return { mgr, updater, opened, seen }
}

describe('UpdateManager: installed build', () => {
  it('never downloads on its own: a found update waits for the user, with version, notes and the check time', async () => {
    const t = setup()
    t.updater.checkImpl = async () => t.updater.emit('update-available', { version: '1.0.5', releaseNotes: '<p>Faster startup</p>' })
    const status = await t.mgr.check()
    expect(t.updater.autoDownload).toBe(false)
    expect(t.updater.autoInstallOnAppQuit).toBe(false)
    expect(t.updater.allowDowngrade).toBe(false)
    expect(status).toMatchObject({ state: 'available', version: '1.0.5', notes: 'Faster startup', canInstall: true, currentVersion: '1.0.4', checkedAt: 1_700_000_000_000 })
    expect(status.portable).toBeUndefined()
  })

  it('"up to date" is reported, also when the feed offers the same or an older version', async () => {
    const t = setup()
    t.updater.checkImpl = async () => t.updater.emit('update-not-available', {})
    expect((await t.mgr.check()).state).toBe('none')
    t.updater.checkImpl = async () => t.updater.emit('update-available', { version: '1.0.4' })
    expect((await t.mgr.check()).state).toBe('none')
    t.updater.checkImpl = async () => t.updater.emit('update-available', { version: '0.9.0' })
    expect((await t.mgr.check()).state).toBe('none')
  })

  it('refuses a hostile version string from the feed', async () => {
    const t = setup()
    t.updater.checkImpl = async () => t.updater.emit('update-available', { version: '9.9.9/../../evil' })
    expect((await t.mgr.check()).state).toBe('none')
  })

  it('download -> progress -> downloaded -> install (silent, relaunch)', async () => {
    const t = setup()
    t.updater.checkImpl = async () => t.updater.emit('update-available', { version: '1.0.5', releaseNotes: 'notes' })
    await t.mgr.check()
    t.updater.downloadImpl = async () => {
      t.updater.emit('download-progress', { percent: 42.4 })
      expect(t.mgr.getStatus()).toMatchObject({ state: 'downloading', percent: 42, version: '1.0.5', notes: 'notes' })
      t.updater.emit('update-downloaded', { version: '1.0.5' })
    }
    expect(await t.mgr.install()).toMatchObject({ state: 'available' }) // nothing downloaded yet: ignored
    expect(t.updater.installed).toEqual([])
    await t.mgr.download()
    expect(t.mgr.getStatus()).toMatchObject({ state: 'downloaded', version: '1.0.5', notes: 'notes' })
    await t.mgr.install()
    expect(t.updater.installed).toEqual([[true, true]])
  })

  it('download is ignored unless an update was found', async () => {
    const t = setup()
    const spy = vi.spyOn(t.updater, 'downloadUpdate')
    await t.mgr.download()
    expect(spy).not.toHaveBeenCalled()
    expect(t.mgr.getStatus().state).toBe('idle')
  })

  it('a failed download (blocked, bad checksum, offline) keeps the version and offers the installer fallback', async () => {
    const t = setup()
    t.updater.checkImpl = async () => t.updater.emit('update-available', { version: '1.0.5' })
    await t.mgr.check()
    t.updater.downloadImpl = async () => {
      throw new Error('sha512 checksum mismatch')
    }
    const status = await t.mgr.download()
    expect(status).toMatchObject({ state: 'error', fallback: true, version: '1.0.5' })
    expect(status.message).toMatch(/checksum mismatch/)
    expect(t.mgr.openInstaller()).toBe(true)
    expect(t.opened).toEqual(['https://github.com/Sharkjpg/YTM/releases/download/v1.0.5/YTM-Desktop-Setup-1.0.5.exe'])
  })

  it('an installer that cannot start shows the fallback instead of silently quitting', async () => {
    const t = setup()
    t.updater.checkImpl = async () => t.updater.emit('update-available', { version: '1.0.5' })
    await t.mgr.check()
    t.updater.downloadImpl = async () => t.updater.emit('update-downloaded', { version: '1.0.5' })
    await t.mgr.download()
    t.updater.installImpl = () => {
      throw new Error('spawn EPERM')
    }
    expect(await t.mgr.install()).toMatchObject({ state: 'error', fallback: true, version: '1.0.5' })
  })

  it('a failed check (no release yet, offline) is a message with the fallback, never a throw', async () => {
    const t = setup()
    t.updater.checkImpl = async () => {
      throw new Error('Cannot find latest.yml in the latest release artifacts')
    }
    const status = await t.mgr.check()
    expect(status).toMatchObject({ state: 'error', fallback: true })
    expect(status.message).toMatch(/Update check failed/)
    t.mgr.openInstaller() // no version known: the releases page
    expect(t.opened).toEqual([RELEASES_PAGE])
  })

  it('does not start a second check while one runs, nor while downloading', async () => {
    const t = setup()
    let release: () => void = () => undefined
    t.updater.checkImpl = () => new Promise<void>((r) => (release = r))
    const checks = vi.spyOn(t.updater, 'checkForUpdates')
    const first = t.mgr.check()
    await vi.waitFor(() => expect(checks).toHaveBeenCalledTimes(1))
    await t.mgr.check() // ignored: one is already running
    expect(checks).toHaveBeenCalledTimes(1)
    release()
    await first
  })

  it('publishes every change to listeners (the settings page and the title bar badge)', async () => {
    const t = setup()
    t.updater.checkImpl = async () => t.updater.emit('update-available', { version: '1.0.5' })
    await t.mgr.check()
    expect(t.seen.map((s) => s.state)).toEqual(['checking', 'available'])
  })
})

describe('UpdateManager: portable build and dev runs', () => {
  it('the portable build compares with the latest GitHub release and downloads the portable exe in the browser', async () => {
    const t = setup({ portable: true, fetchLatest: async () => ({ version: '1.0.5', notes: 'Portable notes' }) })
    const loaded = vi.fn()
    const status = await new UpdateManager({
      env: { version: '1.0.4', packaged: true, portable: true },
      loadUpdater: async () => void loaded() as never,
      fetchLatest: async () => ({ version: '1.0.5', notes: 'Portable notes' }),
      openUrl: (u) => (t.opened.push(u), true),
      now: () => 1
    }).check()
    expect(loaded).not.toHaveBeenCalled() // electron-updater is never touched
    expect(status).toMatchObject({ state: 'available', version: '1.0.5', notes: 'Portable notes', canInstall: false, portable: true })

    await t.mgr.check()
    await t.mgr.download()
    expect(t.opened).toEqual(['https://github.com/Sharkjpg/YTM/releases/download/v1.0.5/YTM-Desktop-Portable-1.0.5.exe'])
    t.mgr.openInstaller()
    expect(t.opened[1]).toBe(t.opened[0])
  })

  it('the portable build reports "up to date" and survives an unreachable GitHub', async () => {
    expect((await setup({ portable: true, fetchLatest: async () => ({ version: '1.0.4', notes: '' }) }).mgr.check()).state).toBe('none')
    const failing = setup({
      portable: true,
      fetchLatest: async () => {
        throw new Error('GitHub answered 403')
      }
    })
    expect(await failing.mgr.check()).toMatchObject({ state: 'error', fallback: true, portable: true })
  })

  it('a development run is "unsupported" and never touches the network or the updater', async () => {
    const fetchLatest = vi.fn()
    const loadUpdater = vi.fn()
    const mgr = new UpdateManager({ env: { version: '1.0.4', packaged: false, portable: false }, fetchLatest, loadUpdater, openUrl: () => true })
    expect((await mgr.check()).state).toBe('unsupported')
    expect(fetchLatest).not.toHaveBeenCalled()
    expect(loadUpdater).not.toHaveBeenCalled()
  })
})

describe('UpdateManager: Linux builds', () => {
  it('the tar.gz build never relies on electron-updater (which would report "up to date") and opens the release page', async () => {
    const loadUpdater = vi.fn()
    const t = setup({ linux: 'archive', loadUpdater, fetchLatest: async () => ({ version: '1.0.5', notes: 'Linux notes' }) })
    const status = await t.mgr.check()
    expect(loadUpdater).not.toHaveBeenCalled()
    expect(status).toMatchObject({ state: 'available', version: '1.0.5', notes: 'Linux notes', canInstall: false })
    expect(status.portable).toBeUndefined()
    expect(status.message).not.toMatch(/exe/)
    await t.mgr.download()
    t.mgr.openInstaller()
    expect(t.opened).toEqual(['https://github.com/Sharkjpg/YTM/releases/tag/v1.0.5', 'https://github.com/Sharkjpg/YTM/releases/tag/v1.0.5'])
  })

  it('the tar.gz build reports "up to date" only from the latest release document', async () => {
    expect((await setup({ linux: 'archive', fetchLatest: async () => ({ version: '1.0.4', notes: '' }) }).mgr.check()).state).toBe('none')
  })

  it('the AppImage updates in place, and its browser fallback is the AppImage, never the Windows installer', async () => {
    const t = setup({ linux: 'appimage' })
    t.updater.checkImpl = async () => t.updater.emit('update-available', { version: '1.0.5' })
    expect(await t.mgr.check()).toMatchObject({ state: 'available', canInstall: true })
    t.mgr.openInstaller()
    expect(t.opened).toEqual(['https://github.com/Sharkjpg/YTM/releases/download/v1.0.5/YTM-Desktop-1.0.5-linux-x86_64.AppImage'])
  })
})
