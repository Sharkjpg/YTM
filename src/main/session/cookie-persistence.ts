import type { Cookie, Session } from 'electron'
import { isSignInCookie } from './auth-handoff'

const ONE_YEAR_S = 60 * 60 * 24 * 365
const AUTH_DOMAIN = /(^|\.)(google|youtube)\.com$/

/**
 * Electron's persistent partition stores cookies on disk (encrypted by the OS
 * via DPAPI), but cookies *without an expiry* ("session cookies") are dropped
 * on quit. Some Google auth cookies are session cookies, which is why many
 * Electron apps ask you to sign in again after every restart.
 *
 * We promote those to persistent cookies (1 year) and flush the store, so the
 * user signs in exactly once.
 *
 * Flushing writes the cookie database: a sign-in cookie is written within ~2 s (a crash right after signing in must not
 * lose it), every other change (YouTube rotates tracking and preference cookies constantly) is batched for ~30 s. Quit
 * flushes anyway.
 */
export function enableCookiePersistence(ses: Pick<Session, 'cookies'>, delays = { auth: 2000, other: 30_000 }): () => void {
  let flushTimer: NodeJS.Timeout | null = null
  let flushAt = 0
  const scheduleFlush = (ms: number): void => {
    const at = Date.now() + ms
    if (flushTimer) {
      if (flushAt <= at) return // an earlier flush is already due
      clearTimeout(flushTimer)
    }
    flushAt = at
    flushTimer = setTimeout(() => {
      flushTimer = null
      void ses.cookies.flushStore().catch(() => undefined)
    }, ms)
  }

  const promote = async (cookie: Cookie): Promise<void> => {
    const domain = cookie.domain ?? ''
    if (!cookie.session || !AUTH_DOMAIN.test(domain.replace(/^\./, ''))) return
    const host = domain.replace(/^\./, '')
    const path = cookie.path ?? '/'
    try {
      await ses.cookies.set({
        url: `https://${host}${path}`,
        name: cookie.name,
        value: cookie.value,
        // __Host- cookies must not carry a Domain attribute.
        ...(cookie.hostOnly || cookie.name.startsWith('__Host-') ? {} : { domain }),
        path,
        secure: cookie.secure,
        httpOnly: cookie.httpOnly,
        sameSite: cookie.sameSite,
        expirationDate: Math.floor(Date.now() / 1000) + ONE_YEAR_S
      })
    } catch (err) {
      console.warn('[cookies] could not persist session cookie', cookie.name, err)
    }
  }

  const listener = (_e: Electron.Event, cookie: Cookie, _cause: string, removed: boolean): void => {
    if (removed) return
    if (cookie.session) void promote(cookie)
    scheduleFlush(isSignInCookie(cookie) ? delays.auth : delays.other)
  }
  ses.cookies.on('changed', listener)

  // Promote whatever is already there from a previous run.
  void ses.cookies.get({}).then((cookies) => {
    for (const c of cookies) void promote(c)
  })

  return () => {
    ses.cookies.removeListener('changed', listener)
    if (flushTimer) clearTimeout(flushTimer)
  }
}
