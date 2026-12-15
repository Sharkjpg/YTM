/**
 * Pure (Electron-free) security validators. Everything that crosses a trust boundary
 * (renderer IPC, third-party page data, URLs, file names) is checked here, and
 * unit-tested in tests/security.test.ts.
 */
import { isAbsolute, join, normalize, parse, resolve, sep } from 'node:path'
import type { GeneralSettings, LikeState, PageSnapshot, PlayerCommandName, RepeatMode } from '../../shared/types'

// ------------------------------------------------------------------ URLs
/** Only plain https URLs may be handed to the OS (shell.openExternal). No file:, javascript:, cmd:, http:, data:... */
export function isSafeExternalUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 2048) return false
  // Reject control chars / whitespace tricks before parsing.
  if (/[\u0000-\u001f\u007f\s]/.test(raw)) return false
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return false
  }
  if (url.protocol !== 'https:') return false
  if (!url.hostname || url.username || url.password) return false
  return true
}

/** youtube.com and its subdomains (music.youtube.com, www.youtube.com, consent.youtube.com ...). */
const YOUTUBE_HOST = /(^|\.)youtube\.com$/
/**
 * The one non-YouTube host the music view may pass through: the EU cookie-consent page. Sign-in hosts
 * (accounts.google.com ...) are NOT allowed in the view at all; they are intercepted and handed to the sign-in panel.
 */
const CONSENT_HOSTS = new Set(['consent.google.com'])

/**
 * In-app navigation allowlist (will-navigate, redirects, window.open): https pages on YouTube, plus the consent
 * page. Everything else (support.google.com, play.google.com, any third-party site) opens in the default browser.
 * Sub-resources (images, scripts, media) are not navigations and are unaffected.
 */
export function isFirstPartyUrl(raw: string): boolean {
  try {
    const u = new URL(raw)
    return u.protocol === 'https:' && !u.username && !u.password && (YOUTUBE_HOST.test(u.hostname) || CONSENT_HOSTS.has(u.hostname))
  } catch {
    return false
  }
}

/** Artwork shown in our UI / sent to Discord must be https. */
export function sanitizeImageUrl(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length > 2048) return ''
  return isSafeExternalUrl(raw) ? raw : ''
}

// ----------------------------------------------------------------- files
const IMAGE_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif'] as const
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i

/** Reduces any user-supplied name to a safe single path segment ('' when nothing usable is left). */
export function sanitizeFileName(name: unknown): string {
  if (typeof name !== 'string') return ''
  // Drop directories (both separators) and everything before them.
  let base = name.split(/[\\/]/).pop() ?? ''
  base = base.replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '').replace(/^\.+/, '').replace(/[ .]+$/, '').trim()
  if (!base || WINDOWS_RESERVED.test(base)) return ''
  if (base.length > 120) {
    const { name: stem, ext } = parse(base)
    base = stem.slice(0, 120 - ext.length) + ext
  }
  return base
}

export function hasAllowedImageExtension(name: string): boolean {
  const lower = name.toLowerCase()
  return IMAGE_EXTENSIONS.some((ext) => lower.endsWith(ext))
}

/**
 * Resolves `segments` under `baseDir` and returns the absolute path, or null if the result
 * would escape `baseDir` (.., absolute paths, drive letters, UNC, NUL bytes, alternate separators).
 */
export function resolveInside(baseDir: string, ...segments: string[]): string | null {
  if (!baseDir || segments.some((s) => typeof s !== 'string' || s.includes('\0'))) return null
  if (segments.some((s) => isAbsolute(s) || /^[a-zA-Z]:/.test(s) || s.startsWith('\\\\'))) return null
  const base = resolve(baseDir)
  // Treat '\\' as a separator on every platform, so '..\\..\\x' is refused on Linux as it is on Windows.
  const target = resolve(join(base, ...segments.map((s) => normalize(s.replace(/\\/g, '/')))))
  const prefix = base.endsWith(sep) ? base : base + sep
  return target === base || !target.toLowerCase().startsWith(prefix.toLowerCase()) ? null : target
}

/** `app-asset://backgrounds/<file>` -> file name (validated), or null. */
export function parseAssetUrl(raw: string): string | null {
  // URL parsing silently normalizes "/../"; refuse anything that even looks like traversal or
  // smuggled separators instead of relying on that normalization.
  if (typeof raw !== 'string' || raw.length > 600) return null
  if (/(^|[/\\])\.\.?([/\\]|$)|%2e|%2f|%5c|%00|\\/i.test(raw.slice(raw.indexOf('//') + 2))) return null
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return null
  }
  if (url.protocol !== 'app-asset:' || url.hostname !== 'backgrounds') return null
  if (url.search || url.hash || url.username || url.password) return null
  let decoded: string
  try {
    decoded = decodeURIComponent(url.pathname.replace(/^\/+/, ''))
  } catch {
    return null
  }
  // Exactly one clean segment: no traversal, no nested paths.
  if (!decoded || decoded !== sanitizeFileName(decoded) || /[\\/]/.test(decoded)) return null
  return hasAllowedImageExtension(decoded) ? decoded : null
}

export function assetUrlFor(fileName: string): string {
  return `app-asset://backgrounds/${encodeURIComponent(fileName)}`
}

// ------------------------------------------------------------------- IPC
export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype
}

export function isPluginId(v: unknown): v is string {
  return typeof v === 'string' && /^[a-z0-9][a-z0-9-]{0,39}$/.test(v)
}

export function isActionId(v: unknown): v is string {
  return typeof v === 'string' && /^[a-z0-9][a-z0-9-]{0,39}$/.test(v)
}

/** Validates the renderer-supplied general settings patch: known keys, exact types. */
export function sanitizeGeneralPatch(patch: unknown): Partial<GeneralSettings> {
  const out: Partial<GeneralSettings> = {}
  if (!isPlainObject(patch)) return out
  if (patch.mediaKeys === 'native' || patch.mediaKeys === 'global') out.mediaKeys = patch.mediaKeys
  if (typeof patch.launchAtLogin === 'boolean') out.launchAtLogin = patch.launchAtLogin
  if (typeof patch.checkForUpdates === 'boolean') out.checkForUpdates = patch.checkForUpdates
  if (typeof patch.hardwareAcceleration === 'boolean') out.hardwareAcceleration = patch.hardwareAcceleration
  if (typeof patch.blockTelemetry === 'boolean') out.blockTelemetry = patch.blockTelemetry
  return out
}

const COMMANDS = new Set<PlayerCommandName>([
  'play', 'pause', 'toggle-play', 'next', 'previous', 'volume', 'volume-up', 'volume-down',
  'mute', 'unmute', 'toggle-mute', 'like', 'dislike', 'seek', 'shuffle', 'repeat'
])

export function isPlayerCommand(v: unknown): v is PlayerCommandName {
  return typeof v === 'string' && COMMANDS.has(v as PlayerCommandName)
}

/** Finite number in [min, max] or null. */
export function parseNumberInRange(v: unknown, min: number, max: number): number | null {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) return null
  return v
}

// -------------------------------------------- data coming from the web page
const LIKE_STATES: readonly LikeState[] = ['LIKE', 'DISLIKE', 'INDIFFERENT', 'UNKNOWN']
const REPEAT_MODES: readonly RepeatMode[] = ['NONE', 'ALL', 'ONE']

const text = (v: unknown, max = 300): string => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, max) : '')
const num = (v: unknown, min: number, max: number): number => {
  const n = typeof v === 'number' && Number.isFinite(v) ? v : 0
  return Math.min(max, Math.max(min, n))
}

/**
 * The player snapshot originates in a third-party web page. Never trust its shape:
 * rebuild it field by field with strict types, lengths and ranges.
 */
/**
 * The page bridge's position-only message, `{ t: seconds }` (sent for timeupdate instead of a full snapshot). Returns the
 * position, or null for anything else (including a full snapshot, which never has exactly this one key).
 */
export function sanitizeProgress(raw: unknown): number | null {
  if (!isPlainObject(raw)) return null
  const keys = Object.keys(raw)
  if (keys.length !== 1 || keys[0] !== 't' || typeof raw.t !== 'number' || !Number.isFinite(raw.t)) return null
  return num(raw.t, 0, 86400)
}

export function sanitizeSnapshot(raw: unknown): PageSnapshot | null {
  if (!isPlainObject(raw)) return null
  const videoId = typeof raw.videoId === 'string' && /^[\w-]{0,20}$/.test(raw.videoId) ? raw.videoId : ''
  return {
    hasTrack: raw.hasTrack === true,
    isAd: raw.isAd === true,
    videoId,
    title: text(raw.title),
    artist: text(raw.artist),
    album: text(raw.album),
    artworkUrl: sanitizeImageUrl(raw.artworkUrl),
    duration: num(raw.duration, 0, 86400),
    currentTime: num(raw.currentTime, 0, 86400),
    isPlaying: raw.isPlaying === true,
    volume: Math.round(num(raw.volume, 0, 100)),
    isMuted: raw.isMuted === true,
    likeState: LIKE_STATES.includes(raw.likeState as LikeState) ? (raw.likeState as LikeState) : 'UNKNOWN',
    shuffle: raw.shuffle === true,
    repeat: REPEAT_MODES.includes(raw.repeat as RepeatMode) ? (raw.repeat as RepeatMode) : 'NONE'
  }
}
