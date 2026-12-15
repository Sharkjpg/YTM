import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({ app: { isPackaged: true, getPath: () => '/nonexistent', setLoginItemSettings: vi.fn() } }))

import { AUTOSTART_FILE, applyLaunchAtLogin, desktopExecArg } from '../src/main/media/launch-at-login'
import type { LaunchAtLoginDeps } from '../src/main/media/launch-at-login'

function deps(over: Partial<LaunchAtLoginDeps> = {}): LaunchAtLoginDeps & { calls: unknown[]; dir: string } {
  const dir = join(mkdtempSync(join(tmpdir(), 'ytmd-autostart-')), 'autostart')
  const calls: unknown[] = []
  return { platform: 'win32', env: {}, execPath: 'C:\\App\\YTM Desktop.exe', packaged: true, autostartDir: () => dir, setLoginItemSettings: (s) => void calls.push(s), calls, dir, ...over }
}

describe('launch at login', () => {
  it('Windows registers the exe that was launched: the portable exe, not its temporary unpack folder', () => {
    const portable = deps({ env: { PORTABLE_EXECUTABLE_FILE: 'D:\\Tools\\YTM-Desktop-Portable.exe' }, execPath: 'C:\\Temp\\2x9\\YTM Desktop.exe' })
    applyLaunchAtLogin(true, portable)
    applyLaunchAtLogin(false, portable)
    expect(portable.calls).toEqual([
      { openAtLogin: true, path: 'D:\\Tools\\YTM-Desktop-Portable.exe' },
      { openAtLogin: false, path: 'D:\\Tools\\YTM-Desktop-Portable.exe' }
    ])
    const installed = deps()
    applyLaunchAtLogin(true, installed)
    expect(installed.calls).toEqual([{ openAtLogin: true, path: 'C:\\App\\YTM Desktop.exe' }])
  })

  it('Linux writes and removes an XDG autostart entry for the AppImage (or the binary)', () => {
    const d = deps({ platform: 'linux', env: { APPIMAGE: '/home/me/Apps/YTM Desktop.AppImage' }, execPath: '/tmp/.mount_x/ytm-desktop' })
    applyLaunchAtLogin(true, d)
    const file = join(d.dir, AUTOSTART_FILE)
    const text = readFileSync(file, 'utf8')
    expect(text).toMatch(/^\[Desktop Entry\]\n/)
    expect(text).toContain('Type=Application\n')
    expect(text).toContain('Exec="/home/me/Apps/YTM Desktop.AppImage"\n')
    expect(d.calls).toEqual([]) // setLoginItemSettings does nothing on Linux
    applyLaunchAtLogin(false, d)
    expect(existsSync(file)).toBe(false)
    applyLaunchAtLogin(false, d) // already gone: fine

    const tar = deps({ platform: 'linux', execPath: '/opt/ytm/ytm-desktop' })
    applyLaunchAtLogin(true, tar)
    expect(readFileSync(join(tar.dir, AUTOSTART_FILE), 'utf8')).toContain('Exec="/opt/ytm/ytm-desktop"\n')
  })

  it('a development run never registers the bare Electron binary on Linux', () => {
    const d = deps({ platform: 'linux', packaged: false, execPath: '/repo/node_modules/electron/dist/electron' })
    applyLaunchAtLogin(true, d)
    expect(existsSync(join(d.dir, AUTOSTART_FILE))).toBe(false)
  })

  it('quotes the Exec argument as the Desktop Entry spec requires', () => {
    expect(desktopExecArg('/a b/c')).toBe('"/a b/c"')
    expect(desktopExecArg('/a"$`b')).toBe('"/a\\\\"\\\\$\\\\`b"')
    expect(desktopExecArg('/a\\b')).toBe('"/a\\\\\\\\b"') // a literal backslash is four in the file
    expect(desktopExecArg('/100%')).toBe('"/100%%"')
    expect(desktopExecArg('/a\nExec=evil')).toBeNull()
    expect(desktopExecArg('')).toBeNull()
  })
})
