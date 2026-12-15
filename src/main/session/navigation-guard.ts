import type { WebContents } from 'electron'
import { openExternalSafe } from '../security/external'
import { isFirstPartyUrl } from '../security/validators'

// Sign-in hosts only (NOT every *.google.com: support.google.com etc. stay in the normal view).
const AUTH_HOST = /^(accounts\.google\.com|accounts\.youtube\.com|myaccount\.google\.com|gds\.google\.com)$/

export function isYtmUrl(url: string): boolean {
  try {
    return new URL(url).hostname === 'music.youtube.com'
  } catch {
    return false
  }
}

export function isGoogleAuthUrl(url: string): boolean {
  try {
    const u = new URL(url)
    return u.protocol === 'https:' && AUTH_HOST.test(u.hostname)
  } catch {
    return false
  }
}

export interface NavigationGuardOptions {
  /** A Google sign-in URL was requested (link, redirect or window.open): start the real-browser sign-in. */
  onGoogleAuth: (url: string) => void
}

/** At most one page-triggered "open in the default browser" per this many ms; the rest are dropped. */
export const EXTERNAL_OPEN_INTERVAL_MS = 2000

/** A frame that started a navigation: only the page itself (no parent frame) may send the user to the browser. */
type Initiator = { parent: unknown } | null | undefined

/**
 * - Any Google OAuth / sign-in navigation of the music view (the "Sign in" buttons, a redirect, window.open) is
 *   cancelled and handed to the dedicated sign-in window, which shares this view's session. accounts.google.com
 *   never loads inside the music view itself.
 * - Other YouTube/Google popups navigate in place; everything else is handed
 *   to the user's default browser, but only when the page itself (not an embedded frame) asked, and at most once per
 *   EXTERNAL_OPEN_INTERVAL_MS, so a page or ad cannot flood the browser with tabs.
 */
export function installNavigationGuard(wc: WebContents, options: NavigationGuardOptions): void {
  let lastExternal = Number.NEGATIVE_INFINITY
  const openInBrowser = (url: string, initiator?: Initiator): void => {
    if (initiator && initiator.parent !== null) {
      console.warn('[security] dropped an external link opened by an embedded frame')
      return
    }
    const now = Date.now()
    if (now - lastExternal < EXTERNAL_OPEN_INTERVAL_MS) {
      console.warn('[security] dropped an external link (too many in a row)')
      return
    }
    lastExternal = now
    openExternalSafe(url) // https only; anything else is dropped
  }

  // (window.open's details do not say which frame asked; the rate limit still applies.)
  wc.setWindowOpenHandler(({ url }) => {
    if (isGoogleAuthUrl(url)) {
      options.onGoogleAuth(url)
      return { action: 'deny' }
    }
    if (isYtmUrl(url) || isFirstPartyUrl(url)) {
      // Keep it in the main view instead of spawning a window.
      setImmediate(() => void wc.loadURL(url))
      return { action: 'deny' }
    }
    openInBrowser(url)
    return { action: 'deny' }
  })

  // The offline page (data:) is loaded with loadURL, which raises none of these events, so it needs no exception here.
  const onNavigate = (event: { preventDefault: () => void }, url: string, initiator?: Initiator): void => {
    if (isGoogleAuthUrl(url)) {
      event.preventDefault()
      options.onGoogleAuth(url)
      return
    }
    if (isFirstPartyUrl(url)) return
    event.preventDefault()
    openInBrowser(url, initiator)
  }
  // Electron 45 reports link clicks and script navigations (location.assign, which is what YouTube Music's sidebar
  // "Sign in" button does) ONLY through will-frame-navigate; will-navigate never fires for them. Keep both so older
  // Electron versions behave the same. Sub-frames (cookie-sync iframes etc.) are left alone: only the page itself matters.
  wc.on('will-navigate', (event, url) => onNavigate(event, url, event.initiator))
  wc.on('will-frame-navigate', (event) => {
    if (event.isMainFrame) onNavigate(event, event.url, event.initiator)
  })

  // Server-side redirects (e.g. music.youtube.com/sign-in -> accounts.google.com).
  wc.on('will-redirect', (event) => {
    if (!event.isMainFrame) return
    if (isGoogleAuthUrl(event.url)) {
      event.preventDefault()
      options.onGoogleAuth(event.url)
    } else if (!isFirstPartyUrl(event.url)) {
      // A redirect must not be able to carry the music view off the allowlist.
      event.preventDefault()
      console.warn('[security] blocked redirect to a non-allowlisted host')
    }
  })
}

/**
 * Our own React pages never navigate and never open windows: anything that tries is blocked
 * (external https links go to the default browser).
 */
export function lockdownRenderer(wc: WebContents): void {
  wc.setWindowOpenHandler(({ url }) => {
    openExternalSafe(url)
    return { action: 'deny' }
  })
  wc.on('will-navigate', (event, url) => {
    event.preventDefault()
    openExternalSafe(url)
  })
  wc.on('will-frame-navigate', (event) => {
    if (!event.isMainFrame) return
    event.preventDefault()
    openExternalSafe(event.url)
  })
  wc.on('will-attach-webview', (event) => event.preventDefault())
}
