/**
 * Pure helpers for the in-app updater (no Electron, no network): version comparison, the GitHub release URLs the
 * "Download latest installer" fallback opens, and the cleanup of release notes before they reach the UI.
 *
 * Every URL the updater can ever open is built HERE from a validated version string. The renderer never sends a URL
 * (the IPC channels carry no arguments), so a compromised page cannot turn the updater into an "open this link" gadget.
 */

export const RELEASE_OWNER = 'Sharkjpg'
export const RELEASE_REPO = 'YTM'
export const RELEASES_PAGE = `https://github.com/${RELEASE_OWNER}/${RELEASE_REPO}/releases/latest`
export const LATEST_RELEASE_API = `https://api.github.com/repos/${RELEASE_OWNER}/${RELEASE_REPO}/releases/latest`

/** Release asset names, as electron-builder.yml (`artifactName`) produces them. */
export const SETUP_ASSET = (version: string): string => `YTM-Desktop-Setup-${version}.exe`
const PORTABLE_ASSET = (version: string): string => `YTM-Desktop-Portable-${version}.exe`
const APPIMAGE_ASSET = (version: string): string => `YTM-Desktop-${version}-linux-x86_64.AppImage`

const VERSION = /^\d{1,4}\.\d{1,4}\.\d{1,4}(?:-[0-9A-Za-z.]{1,24})?$/

/** "v1.2.3" or "1.2.3" to "1.2.3"; '' for anything that is not a plain semver (nothing odd ever reaches a URL). */
export function normalizeVersion(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  const v = raw.trim().replace(/^v/i, '')
  return VERSION.test(v) ? v : ''
}

/** True when `candidate` is a newer release than `current` (pre-releases sort before the release they lead up to). */
export function isNewerVersion(candidate: string, current: string): boolean {
  const a = normalizeVersion(candidate)
  const b = normalizeVersion(current)
  if (!a || !b) return false
  const [aMain, aPre = ''] = a.split(/-(.*)/s)
  const [bMain, bPre = ''] = b.split(/-(.*)/s)
  const pa = aMain.split('.').map(Number)
  const pb = bMain.split('.').map(Number)
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] > pb[i]
  }
  if (aPre === bPre) return false
  if (!aPre) return true // 1.0.5 is newer than 1.0.5-beta
  if (!bPre) return false
  return aPre > bPre
}

/** Direct download of one release asset; the releases page when the version is not a clean semver. */
export function installerUrl(version: unknown, kind: 'setup' | 'portable' | 'appimage'): string {
  const v = normalizeVersion(version)
  if (!v) return RELEASES_PAGE
  const name = kind === 'portable' ? PORTABLE_ASSET(v) : kind === 'appimage' ? APPIMAGE_ASSET(v) : SETUP_ASSET(v)
  return `https://github.com/${RELEASE_OWNER}/${RELEASE_REPO}/releases/download/v${v}/${name}`
}

export function releasePageUrl(version: unknown): string {
  const v = normalizeVersion(version)
  return v ? `https://github.com/${RELEASE_OWNER}/${RELEASE_REPO}/releases/tag/v${v}` : RELEASES_PAGE
}

const NOTES_MAX = 1500
const ENTITIES: Record<string, string> = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&nbsp;': ' ' }

/**
 * Release notes arrive as HTML (electron-updater / GitHub) or Markdown (GitHub API). They are shown as plain text: tags
 * and Markdown decoration are removed, entities decoded, length capped. (The UI renders it as a text node anyway.)
 */
export function cleanReleaseNotes(raw: unknown): string {
  let text = ''
  if (typeof raw === 'string') text = raw
  else if (Array.isArray(raw)) {
    text = raw
      .map((entry) => (entry && typeof entry === 'object' && typeof (entry as { note?: unknown }).note === 'string' ? (entry as { note: string }).note : ''))
      .filter(Boolean)
      .join('\n\n')
  }
  text = text
    .slice(0, 20_000)
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>|<\/(p|li|h[1-6]|div|ul|ol)>/gi, '\n')
    .replace(/<li[^>]*>/gi, '- ')
    .replace(/<[^>]*>/g, '')
    .replace(/&(?:amp|lt|gt|quot|nbsp|#39);/g, (m) => ENTITIES[m] ?? m)
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/(\*\*|__)(.+?)\1/g, '$2')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u2028\u2029]/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  return text.length > NOTES_MAX ? text.slice(0, NOTES_MAX).trimEnd() + '…' : text
}

export interface LatestRelease {
  version: string
  notes: string
}

/** The GitHub "latest release" API answer, reduced to what the portable build needs. Drafts and pre-releases are ignored. */
export function parseLatestRelease(json: unknown): LatestRelease | null {
  if (!json || typeof json !== 'object') return null
  const r = json as Record<string, unknown>
  if (r['draft'] === true || r['prerelease'] === true) return null
  const version = normalizeVersion(r['tag_name'])
  if (!version) return null
  return { version, notes: cleanReleaseNotes(r['body']) }
}
