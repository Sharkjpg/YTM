import { app } from 'electron'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** The autostart entry this app writes on Linux (XDG autostart: ~/.config/autostart). */
export const AUTOSTART_FILE = 'ytm-desktop.desktop'

export interface LaunchAtLoginDeps {
  platform: NodeJS.Platform
  env: NodeJS.ProcessEnv
  execPath: string
  packaged: boolean
  /** The XDG autostart folder (Linux). */
  autostartDir: () => string
  setLoginItemSettings: (settings: { openAtLogin: boolean; path?: string }) => void
}

function defaults(): LaunchAtLoginDeps {
  return {
    platform: process.platform,
    env: process.env,
    execPath: process.execPath,
    packaged: app.isPackaged,
    autostartDir: () => join(app.getPath('appData'), 'autostart'),
    setLoginItemSettings: (s) => app.setLoginItemSettings(s)
  }
}

/**
 * One argument of a desktop entry's Exec key: quoted, with the characters the quoting rule reserves escaped, then the
 * string-value escape applied (so a literal backslash becomes four), and % doubled. null for a path no entry can hold.
 */
export function desktopExecArg(path: string): string | null {
  if (!path || /[\r\n\0]/.test(path)) return null
  const quoted = '"' + path.replace(/[`"$\\]/g, (c) => '\\' + c) + '"'
  return quoted.replace(/\\/g, '\\\\').replace(/%/g, '%%')
}

export function desktopEntry(execPath: string): string | null {
  const exec = desktopExecArg(execPath)
  if (!exec) return null
  return ['[Desktop Entry]', 'Type=Application', 'Name=YTM Desktop', `Exec=${exec}`, 'Terminal=false', 'X-GNOME-Autostart-enabled=true', ''].join('\n')
}

/**
 * Starts the app when the user logs in, or stops doing so.
 *
 *  - Windows: the Run entry points at the exe the user launched. For the portable build that is
 *    PORTABLE_EXECUTABLE_FILE, not process.execPath (a temporary folder the portable exe unpacks into).
 *  - Linux: Electron's setLoginItemSettings does nothing there, so an XDG autostart entry is written (the AppImage file
 *    when running from one) or removed. It is only rewritten when it changes.
 */
export function applyLaunchAtLogin(enabled: boolean, deps: LaunchAtLoginDeps = defaults()): void {
  try {
    if (deps.platform === 'linux') {
      const file = join(deps.autostartDir(), AUTOSTART_FILE)
      if (!enabled || !deps.packaged) {
        // (A development run never registers the bare Electron binary.)
        if (existsSync(file)) rmSync(file, { force: true })
        return
      }
      const entry = desktopEntry(deps.env['APPIMAGE'] || deps.execPath)
      if (!entry) return
      let current: string | null = null
      try {
        current = readFileSync(file, 'utf8')
      } catch {
        /* not there yet */
      }
      if (current === entry) return
      mkdirSync(deps.autostartDir(), { recursive: true })
      const tmp = `${file}.tmp`
      writeFileSync(tmp, entry, 'utf8')
      renameSync(tmp, file)
      return
    }
    deps.setLoginItemSettings({ openAtLogin: enabled, path: deps.env['PORTABLE_EXECUTABLE_FILE'] || deps.execPath })
  } catch (err) {
    console.warn('[launch-at-login] could not update the login item', err)
  }
}
