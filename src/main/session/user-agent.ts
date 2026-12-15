import type { Session, WebContents } from 'electron'

/**
 * Google blocks sign-in from embedded browsers ("This browser or app may not
 * be secure") by looking at the User-Agent, the Sec-CH-UA client hints and
 * navigator.userAgentData. Every view presents a clean desktop Chrome; only the sign-in window may switch to a Firefox
 * identity (see below), and always consistently (UA + client hints + navigator.*).
 *
 * The Chrome major version is taken from the *actual* embedded Chromium, so
 * the claimed version always matches real behaviour and never goes stale.
 */

export function chromeMajor(version: string = process.versions.chrome): string {
  return version.split('.')[0] || '130'
}

export function buildChromeUserAgent(version: string = process.versions.chrome): string {
  // Chrome's reduced UA string pins the minor parts to 0.0.0.
  return `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeMajor(version)}.0.0.0 Safari/537.36`
}

export function buildClientHintHeaders(version: string = process.versions.chrome): Record<string, string> {
  const major = chromeMajor(version)
  // Real Chrome order: GREASE brand, Chromium, Google Chrome. No "Electron", no app name.
  return {
    'sec-ch-ua': `"Not_A Brand";v="24", "Chromium";v="${major}", "Google Chrome";v="${major}"`,
    'sec-ch-ua-mobile': '?0',
    'sec-ch-ua-platform': '"Windows"',
    // Full list carries the EXACT Chromium version we are really running.
    'sec-ch-ua-full-version-list': `"Not_A Brand";v="24.0.0.0", "Chromium";v="${version}", "Google Chrome";v="${version}"`
  }
}

// --------------------------------------------------------------------------------------------- Firefox identity
// Fallback identity for the Google sign-in window ONLY. Google's embedded-browser check scrutinises anything that claims
// to be Chrome (client hints, userAgentData, window.chrome ...); Firefox has none of those, so there is nothing to mismatch.

/** Firefox 140 shipped on 2025-06-24; Mozilla releases every 4 weeks. Tracks "current Firefox" without a hard-coded, stale number. */
const FIREFOX_140_RELEASE = Date.UTC(2025, 5, 24)
const FIREFOX_RELEASE_CYCLE_MS = 28 * 24 * 60 * 60 * 1000

export function firefoxMajor(now: number = Date.now()): number {
  return 140 + Math.max(0, Math.floor((now - FIREFOX_140_RELEASE) / FIREFOX_RELEASE_CYCLE_MS))
}

export function buildFirefoxUserAgent(now: number = Date.now()): string {
  const v = firefoxMajor(now)
  return `Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:${v}.0) Gecko/20100101 Firefox/${v}.0`
}

/** Which browser identity the sign-in window presents. */
export type SignInUaMode = 'chrome' | 'firefox'

/** webContents id -> identity override. Only the sign-in window is ever registered; every other view keeps the Chrome identity. */
const contentsMode = new Map<number, SignInUaMode>()

export function setContentsUaMode(webContentsId: number, mode: SignInUaMode | null): void {
  if (mode) contentsMode.set(webContentsId, mode)
  else contentsMode.delete(webContentsId)
}

/**
 * Order the sign-in window tries identities in. `YTMD_SIGNIN_UA=chrome|firefox` forces one (diagnostics).
 * Firefox goes first: in testing against accounts.google.com on Electron 45 (Chromium 156) every Chrome-claiming
 * identity, even a fully consistent one, was sent to /v3/signin/rejected; Firefox was not (see docs/SECURITY_AUDIT.md).
 */
export function signInModeOrder(forced?: string): SignInUaMode[] {
  if (forced === 'chrome' || forced === 'firefox') return [forced]
  return ['firefox', 'chrome']
}

/** The User-Agent a contents with this mode must send (and report in navigator.userAgent). */
export function userAgentForMode(mode: SignInUaMode): string {
  return mode === 'firefox' ? buildFirefoxUserAgent() : buildChromeUserAgent()
}

/** The Chrome identity's header strings, built once per Chromium version (not on every request). */
let chromeIdentity: { version: string; userAgent: string; hints: [string, string][]; hintNames: Set<string> } | null = null

function chromeHeaders(version: string): NonNullable<typeof chromeIdentity> {
  if (chromeIdentity?.version !== version) {
    const hints = Object.entries(buildClientHintHeaders(version))
    chromeIdentity = { version, userAgent: buildChromeUserAgent(version), hints, hintNames: new Set(hints.map(([k]) => k)) }
  }
  return chromeIdentity
}

/** Remove any header (case-insensitive) that would reveal Electron or the app name. */
export function sanitizeRequestHeaders(
  headers: Record<string, string | string[]>,
  version: string = process.versions.chrome,
  mode: SignInUaMode = 'chrome'
): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {}
  const chrome = chromeHeaders(version)
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase()
    if (lower === 'user-agent') continue
    // Chrome identity: replace the hints with the matching set. Firefox identity: Firefox sends no client hints at all.
    if (chrome.hintNames.has(lower) || (mode === 'firefox' && lower.startsWith('sec-ch-'))) continue
    out[key] = value
  }
  out['User-Agent'] = mode === 'firefox' ? buildFirefoxUserAgent() : chrome.userAgent
  if (mode === 'chrome') for (const [k, v] of chrome.hints) out[k] = v
  return out
}

const HEADER_FILTER_URLS = [
  '*://*.google.com/*',
  '*://*.youtube.com/*',
  '*://*.googleusercontent.com/*',
  '*://*.gstatic.com/*',
  '*://*.googleapis.com/*',
  '*://*.ytimg.com/*',
  '*://*.googlevideo.com/*'
]

/**
 * Applies the clean UA + client hints to a session. `headers: false` sets only the session's User-Agent: the default
 * session hosts this app's own pages and the artwork they show, where no Google check looks at the client hints, so it
 * needs no per-request header hook (persist:ytm, which the music view and the sign-in window use, keeps it).
 */
export function applyUserAgentToSession(ses: Session, options: { headers?: boolean } = {}): void {
  ses.setUserAgent(buildChromeUserAgent(), 'en-US,en')
  if (options.headers === false) return
  ses.webRequest.onBeforeSendHeaders({ urls: HEADER_FILTER_URLS }, (details, callback) => {
    // The sign-in window shares this session; its requests follow the identity it registered (see signin-window.ts).
    const mode = (details.webContentsId !== undefined && contentsMode.get(details.webContentsId)) || 'chrome'
    callback({ requestHeaders: sanitizeRequestHeaders(details.requestHeaders, process.versions.chrome, mode) })
  })
}

/**
 * Per-contents UA. We deliberately do NOT attach the DevTools-protocol debugger
 * (Emulation.setUserAgentOverride): a permanently attached CDP client fights with the
 * real DevTools (F12) and shows up as an automation signal. The session-level UA +
 * onBeforeSendHeaders client hints cover the network side; the page-side
 * navigator.userAgentData is normalised by the preload (see preload/ytm-relay.ts).
 */
export function applyUserAgentToContents(wc: WebContents): void {
  wc.setUserAgent(buildChromeUserAgent())
}
