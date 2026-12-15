import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enableCookiePersistence } from '../src/main/session/cookie-persistence'

type Listener = (e: unknown, cookie: Record<string, unknown>, cause: string, removed: boolean) => void

function fakeSession() {
  let listener: Listener | null = null
  const cookies = {
    on: (_: string, l: Listener) => void (listener = l),
    removeListener: () => void (listener = null),
    get: async () => [],
    set: vi.fn(async () => undefined),
    flushStore: vi.fn(async () => undefined)
  }
  const change = (name: string, domain = '.youtube.com'): void => listener?.({}, { name, domain, session: false }, 'explicit', false)
  return { ses: { cookies } as never, cookies, change }
}

describe('cookie store flushes', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('batches ordinary cookie churn for ~30 s instead of writing the database every 2 s', () => {
    const t = fakeSession()
    const stop = enableCookiePersistence(t.ses)
    t.change('VISITOR_INFO1_LIVE')
    vi.advanceTimersByTime(5000)
    t.change('PREF')
    vi.advanceTimersByTime(20_000)
    expect(t.cookies.flushStore).not.toHaveBeenCalled()
    vi.advanceTimersByTime(5000)
    expect(t.cookies.flushStore).toHaveBeenCalledTimes(1)
    stop()
  })

  it('a sign-in cookie is written within ~2 s, also when a slow flush was already waiting', () => {
    const t = fakeSession()
    const stop = enableCookiePersistence(t.ses)
    t.change('PREF')
    vi.advanceTimersByTime(1000)
    t.change('SAPISID', '.google.com')
    vi.advanceTimersByTime(2000)
    expect(t.cookies.flushStore).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(60_000)
    expect(t.cookies.flushStore).toHaveBeenCalledTimes(1) // the slow one was folded into it
    stop()
  })
})
