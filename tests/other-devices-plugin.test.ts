import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const ipcOn = vi.fn()
const ipcOff = vi.fn()
vi.mock('electron', () => ({ ipcMain: { on: (...a: unknown[]) => ipcOn(...a), removeListener: (...a: unknown[]) => ipcOff(...a) } }))
const pageCalls: string[] = []
let readyCallback: (() => void) | null = null
vi.mock('../src/main/page-injector', () => ({
  execInPage: (_wc: unknown, code: string) => void pageCalls.push(code),
  whenYtmReady: (_w: unknown, cb: () => void) => {
    readyCallback = cb
    return () => undefined
  }
}))

import { otherDevicesPlugin } from '../src/plugins/other-devices'
import { PlayerStateStore } from '../src/main/providers/player-store'
import type { PluginContext } from '../src/plugins/types'

/** A history response with the given videos, newest first. */
const history = (...rows: [string, string, string][]) => ({
  contents: {
    x: rows.map(([id, title, artist]) => ({
      musicResponsiveListItemRenderer: {
        playlistItemData: { videoId: id },
        flexColumns: [
          { musicResponsiveListItemFlexColumnRenderer: { text: { runs: [{ text: title }] } } },
          { musicResponsiveListItemFlexColumnRenderer: { text: { runs: [{ text: artist }] } } }
        ],
        fixedColumns: [{ musicResponsiveListItemFixedColumnRenderer: { text: { runs: [{ text: '3:00' }] } } }]
      }
    }))
  }
})

function setup() {
  const store = new PlayerStateStore()
  const registered = new Map<string, () => void | Promise<void>>()
  let status: Record<string, unknown> = {}
  let answer: unknown = { status: 200, loggedIn: true, body: JSON.stringify(history(['aaaaaaaaaaa', 'Baseline', 'X'])) }
  const executed: string[] = []
  const cookieQueries: unknown[] = []
  const wc = {
    session: {
      cookies: {
        get: vi.fn(async (filter: unknown) => {
          cookieQueries.push(filter)
          return [
            { name: 'SAPISID', value: 'sapisid-value' },
            { name: '__Secure-3PAPISID', value: 'three-p-value' },
            { name: 'SID', value: 'must-not-be-forwarded' }
          ]
        })
      }
    },
    isDestroyed: () => false,
    isLoading: () => false,
    executeJavaScript: vi.fn(async (code: string) => {
      executed.push(code)
      if (code.includes('watchEndpoint')) return true // the continue navigation
      if (answer instanceof Error) throw answer
      return answer
    })
  }
  const winListeners = new Map<string, () => void>()
  const win = {
    isDestroyed: () => false,
    isVisible: () => visible,
    isMinimized: () => minimized,
    on: (e: string, cb: () => void) => void winListeners.set(e, cb),
    removeListener: (e: string) => void winListeners.delete(e)
  }
  let visible = true
  let minimized = false
  const windows = { ytmContents: () => wc, mainWindow: win }
  const commands = {
    register: (list: { id: string; run: () => void | Promise<void> }[]) => {
      list.forEach((c) => registered.set(c.id, c.run))
      return () => list.forEach((c) => registered.delete(c.id))
    }
  }
  const ctx = {
    services: { windows, store, commands },
    settings: { get: () => ({}), set: vi.fn(), onChange: vi.fn() },
    setStatus: (s: Record<string, unknown>) => void (status = s),
    registerCommands: (list: { id: string; run: () => void | Promise<void> }[]) => list.forEach((c) => registered.set(c.id, c.run)),
    onAction: vi.fn(),
    log: vi.fn()
  } as unknown as PluginContext
  return {
    ctx,
    store,
    registered,
    wc,
    executed,
    cookieQueries,
    winListeners,
    status: () => status,
    setAnswer: (a: unknown) => void (answer = a),
    window: { hide: () => (visible = false), minimize: () => (minimized = true), show: () => ((visible = true), (minimized = false)) }
  }
}

describe('Other Devices plugin', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    pageCalls.length = 0
    readyCallback = null
    ipcOn.mockClear()
    ipcOff.mockClear()
  })
  afterEach(() => vi.useRealTimers())

  const lastRemote = (): string | undefined => [...pageCalls].reverse().find((c) => c.includes('setRemote'))
  const start = async () => {
    const t = setup()
    const dispose = (await otherDevicesPlugin.start(t.ctx)) as () => void
    readyCallback?.() // the page finished loading: first look in ~4 s
    return { ...t, dispose }
  }

  it('makes its first check a few seconds after the page is up, and shows an entry it did not see being played as "last played"', async () => {
    const t = await start()
    await vi.advanceTimersByTimeAsync(20_000)
    expect(t.wc.executeJavaScript).toHaveBeenCalledTimes(1)
    expect(String(t.status()['state'])).toBe('Last played on another device: Baseline - X')
    expect(lastRemote()).toContain('"title":"Baseline"')
    expect(lastRemote()).toContain('"playing":false')
    t.dispose()
  })

  it('a newer entry appearing later is "probably playing", and is shown in the player-bar chip', async () => {
    const t = await start()
    await vi.advanceTimersByTimeAsync(20_000)
    t.setAnswer({ status: 200, loggedIn: true, body: JSON.stringify(history(['bbbbbbbbbbb', 'On my phone', 'Phone Artist'], ['aaaaaaaaaaa', 'Baseline', 'X'])) })
    await vi.advanceTimersByTimeAsync(35_000)
    expect(String(t.status()['state'])).toBe('Probably playing on another device: On my phone - Phone Artist')
    expect(lastRemote()).toContain('"playing":true')
    t.dispose()
  })

  it('while this PC is paused, the newest history entry from the phone becomes a one-click "play here" notice', async () => {
    const t = await start()
    t.store.update({ videoId: 'localvideo01', hasTrack: true, isPlaying: true }) // played here ...
    t.store.update({ isPlaying: false }) // ... then paused ("This PC: paused")
    t.setAnswer({ status: 200, loggedIn: true, body: JSON.stringify(history(['phonetrack01', 'From my phone', 'Phone Artist'], ['localvideo01', 'Local', 'L'])) })
    await vi.advanceTimersByTimeAsync(20_000)
    expect(String(t.status()['state'])).toBe('Last played on another device: From my phone - Phone Artist')
    expect(t.status()['canContinue']).toBe(true)
    expect(String(t.status()['hint'])).toMatch(/cannot (pause or skip|control) .*phone/)
    expect(Number(t.status()['checkedAt'])).toBeGreaterThan(0)
    expect(lastRemote()).toContain('"title":"From my phone"')
    await t.registered.get('remote:continue')!()
    expect(t.executed.find((c) => c.includes('watchEndpoint'))).toContain('"videoId":"phonetrack01"')
    t.dispose()
  })

  it('states that it only resumes tracks here and cannot control the phone', () => {
    expect(otherDevicesPlugin.description).toMatch(/not a remote control/)
    expect(otherDevicesPlugin.description).toMatch(/cannot pause, skip/)
  })

  it('does not look while this PC is playing, or while the window is minimized or hidden to the tray', async () => {
    const t = await start()
    await vi.advanceTimersByTimeAsync(20_000)
    const calls = () => t.wc.executeJavaScript.mock.calls.length
    const base = calls()
    t.store.update({ videoId: 'localvideo01', hasTrack: true, isPlaying: true })
    await vi.advanceTimersByTimeAsync(120_000)
    expect(calls()).toBe(base) // playing here: nothing to look for
    t.store.update({ isPlaying: false })
    t.window.minimize()
    await vi.advanceTimersByTimeAsync(120_000)
    expect(calls()).toBe(base) // minimized
    t.window.show()
    t.window.hide()
    await vi.advanceTimersByTimeAsync(120_000)
    expect(calls()).toBe(base) // in the tray
    t.window.show()
    await vi.advanceTimersByTimeAsync(40_000)
    expect(calls()).toBeGreaterThan(base) // back on screen and idle: it looks again
    t.dispose()
  })

  it('never reports what this PC itself played', async () => {
    const t = await start()
    t.store.update({ videoId: 'aaaaaaaaaaa', hasTrack: true, isPlaying: true }) // we played the track at the top of the history
    t.store.update({ isPlaying: false })
    await vi.advanceTimersByTimeAsync(20_000)
    expect(String(t.status()['state'])).toBe('Nothing new on other devices')
    expect(lastRemote()).toContain('setRemote(null)')
    t.dispose()
  })

  it('a track restored paused at launch is local even though it never played here', async () => {
    const t = await start()
    t.store.update({ videoId: 'aaaaaaaaaaa', hasTrack: true, isPlaying: false }) // resumed paused: never "played"
    await vi.advanceTimersByTimeAsync(20_000)
    expect(String(t.status()['state'])).toBe('Nothing new on other devices')
    expect(t.status()['canContinue']).toBe(false)
    t.dispose()
  })

  it('stops listening to the player store when disposed', async () => {
    const t = await start()
    await vi.advanceTimersByTimeAsync(20_000)
    expect(t.status()['canContinue']).toBe(true) // a notice is up: playing here would clear it
    t.dispose()
    pageCalls.length = 0
    t.store.update({ videoId: 'localvideo01', hasTrack: true, isPlaying: true })
    expect(lastRemote()).toBeUndefined()
  })

  it('starting playback here clears the notice', async () => {
    const t = await start()
    await vi.advanceTimersByTimeAsync(20_000)
    expect(t.registered.has('remote:continue')).toBe(true)
    t.store.update({ videoId: 'localvideo01', hasTrack: true, isPlaying: true })
    expect(lastRemote()).toContain('setRemote(null)')
    expect(t.registered.has('remote:continue')).toBe(false)
    t.dispose()
  })

  it('"Continue on this PC" starts that exact video through the page\'s own navigation', async () => {
    const t = await start()
    await vi.advanceTimersByTimeAsync(20_000)
    await t.registered.get('remote:continue')!()
    const nav = t.executed.find((c) => c.includes('watchEndpoint'))!
    expect(nav).toContain('"videoId":"aaaaaaaaaaa"')
    t.dispose()
  })

  it('dismiss hides the notice until something new appears', async () => {
    const t = await start()
    await vi.advanceTimersByTimeAsync(20_000)
    await t.registered.get('remote:dismiss')!()
    expect(lastRemote()).toContain('setRemote(null)')
    await vi.advanceTimersByTimeAsync(35_000)
    expect(String(t.status()['state'])).toBe('Nothing new on other devices')
    t.dispose()
  })

  it('says so when the account is signed out, and never claims anything', async () => {
    const t = setup()
    t.setAnswer({ status: 0, loggedIn: false, body: '' })
    await otherDevicesPlugin.start(t.ctx)
    readyCallback?.()
    await vi.advanceTimersByTimeAsync(20_000)
    expect(String(t.status()['state'])).toMatch(/Sign in/)
    expect(lastRemote()).toContain('setRemote(null)')
  })

  it('surfaces failures in Settings instead of swallowing them', async () => {
    const t = setup()
    await otherDevicesPlugin.start(t.ctx)
    readyCallback?.()
    t.setAnswer({ status: 403, loggedIn: true, body: '' })
    await vi.advanceTimersByTimeAsync(20_000)
    expect(String(t.status()['error'])).toMatch(/refused.*403/)
    t.setAnswer({ status: 500, loggedIn: true, body: '{}' })
    await vi.advanceTimersByTimeAsync(35_000)
    expect(String(t.status()['error'])).toMatch(/unexpected answer \(500\)/)
    t.setAnswer({ status: 200, loggedIn: true, body: 'not json at all' })
    await vi.advanceTimersByTimeAsync(35_000)
    expect(String(t.status()['error'])).toMatch(/Could not check/)
    t.setAnswer(new Error('page navigated away'))
    await vi.advanceTimersByTimeAsync(35_000)
    expect(String(t.status()['error'])).toContain('page navigated away')
    // and it recovers by itself
    t.setAnswer({ status: 200, loggedIn: true, body: JSON.stringify(history(['zzzzzzzzzzz', 'Back', 'Y'])) })
    await vi.advanceTimersByTimeAsync(35_000)
    expect(t.status()['error']).toBeUndefined()
  })

  it('text from the page only ever reaches the chip as data (JSON), never as code', async () => {
    const t = setup()
    t.setAnswer({ status: 200, loggedIn: true, body: JSON.stringify(history(['aaaaaaaaaaa', '"); alert(1); ("</script>', 'x'])) })
    await otherDevicesPlugin.start(t.ctx)
    readyCallback?.()
    await vi.advanceTimersByTimeAsync(20_000)
    const call = lastRemote()!
    // the payload is a single JSON literal inside setRemote(...), so the quote and the tag are escaped, not executable
    const literal = /setRemote\((.*)\);/.exec(call)![1]
    expect(JSON.parse(literal).title).toBe('"); alert(1); ("</script>')
  })

  it('forwards the sign-in cookies from the session store to the page, and only the ones the hash needs', async () => {
    const t = await start()
    await vi.advanceTimersByTimeAsync(20_000)
    expect(t.cookieQueries[0]).toEqual({ url: 'https://music.youtube.com' })
    const code = t.executed[0]
    expect(code).toContain('"SAPISID":"sapisid-value"')
    expect(code).toContain('"__Secure-3PAPISID":"three-p-value"')
    expect(code).not.toContain('must-not-be-forwarded')
    t.dispose()
  })

  it('an empty history is reported as such, with the reason, not as "nothing new"', async () => {
    const t = setup()
    t.setAnswer({ status: 200, loggedIn: true, body: JSON.stringify({ contents: {} }) })
    await otherDevicesPlugin.start(t.ctx)
    readyCallback?.()
    await vi.advanceTimersByTimeAsync(20_000)
    expect(String(t.status()['state'])).toBe('YouTube Music returned no listening history')
    expect(String(t.status()['hint'])).toMatch(/paused or cleared/)
    expect(t.status()['tone']).toBe('warn')
    expect(t.status()['canContinue']).toBe(false)
    expect(lastRemote()).toContain('setRemote(null)')
  })

  it('a page that has not finished loading is "still loading" and is retried within seconds, not called signed out', async () => {
    const t = setup()
    t.setAnswer({ status: 0, loggedIn: false, body: '', notReady: true })
    await otherDevicesPlugin.start(t.ctx)
    readyCallback?.()
    await vi.advanceTimersByTimeAsync(20_000)
    expect(String(t.status()['state'])).toContain('still loading')
    expect(t.status()['tone']).toBe('error')
    const before = t.wc.executeJavaScript.mock.calls.length
    t.setAnswer({ status: 200, loggedIn: true, body: JSON.stringify(history(['aaaaaaaaaaa', 'Now ready', 'X'])) })
    await vi.advanceTimersByTimeAsync(20_000) // well under the normal 30 s
    expect(t.wc.executeJavaScript.mock.calls.length).toBeGreaterThan(before)
    expect(String(t.status()['state'])).toContain('Now ready')
  })

  it('names the missing cookie when YouTube refuses a request that carried no authorization', async () => {
    const t = setup()
    t.setAnswer({ status: 401, loggedIn: true, body: '', authed: false })
    await otherDevicesPlugin.start(t.ctx)
    readyCallback?.()
    await vi.advanceTimersByTimeAsync(20_000)
    expect(String(t.status()['error'])).toMatch(/no readable sign-in cookie/)
  })

  it('publishes what Settings needs: tone, hint, a Continue flag and the time of the check', async () => {
    const t = await start()
    await vi.advanceTimersByTimeAsync(20_000)
    expect(t.status()['tone']).toBe('ok')
    expect(t.status()['canContinue']).toBe(true)
    expect(String(t.status()['hint'])).toMatch(/continue it here/)
    expect(Number(t.status()['checkedAt'])).toBeGreaterThan(0)
    t.dispose()
  })

  it('"Check now" shows that it is checking, and answers even when the view is gone', async () => {
    const t = setup()
    let handler: ((id: string) => void | Promise<void>) | null = null
    ;(t.ctx.onAction as unknown as ReturnType<typeof vi.fn>).mockImplementation((h: typeof handler) => void (handler = h))
    await otherDevicesPlugin.start(t.ctx)
    readyCallback?.()
    const pending = handler!('check')
    expect(String(t.status()['state'])).toBe('Checking…')
    await pending
    expect(String(t.status()['state'])).toMatch(/Last played on another device: Baseline/)
    // no YouTube Music view at all: a message, not silence
    const gone = setup()
    ;(gone.ctx.services.windows as unknown as { ytmContents: () => null }).ytmContents = () => null
    ;(gone.ctx.onAction as unknown as ReturnType<typeof vi.fn>).mockImplementation((h: typeof handler) => void (handler = h))
    await otherDevicesPlugin.start(gone.ctx)
    await handler!('check')
    expect(String(gone.status()['error'])).toMatch(/not open yet/)
  })

  it('the "continue" action checks first when nothing is known, then opens the track here; "dismiss" hides it', async () => {
    const t = setup()
    let handler: ((id: string) => void | Promise<void>) | null = null
    ;(t.ctx.onAction as unknown as ReturnType<typeof vi.fn>).mockImplementation((h: typeof handler) => void (handler = h))
    await otherDevicesPlugin.start(t.ctx)
    readyCallback?.()
    await handler!('continue') // no check has run yet
    expect(t.executed.find((c) => c.includes('watchEndpoint'))).toContain('"videoId":"aaaaaaaaaaa"')
    await handler!('dismiss')
    expect(String(t.status()['state'])).toBe('Nothing new on other devices')
    expect(t.status()['canContinue']).toBe(false)
  })

  it('coming back to the window refreshes right away (but not in a burst)', async () => {
    const t = await start()
    await vi.advanceTimersByTimeAsync(20_000)
    expect(t.winListeners.size).toBe(5) // show, restore, focus + hide, minimize
    const base = t.wc.executeJavaScript.mock.calls.length
    t.winListeners.get('focus')!() // just checked: too soon, nothing happens
    await vi.advanceTimersByTimeAsync(100)
    expect(t.wc.executeJavaScript.mock.calls.length).toBe(base)
    await vi.advanceTimersByTimeAsync(9_000) // past the 8 s guard, still before the 30 s timer would look
    t.winListeners.get('show')!()
    await vi.advanceTimersByTimeAsync(100)
    expect(t.wc.executeJavaScript.mock.calls.length).toBe(base + 1)
    t.dispose()
    expect(t.winListeners.size).toBe(0)
  })

  it('has no polling timer while the window is minimized or hidden in the tray, and re-arms it on return', async () => {
    const t = await start()
    const armed = vi.getTimerCount()
    t.window.minimize()
    t.winListeners.get('minimize')!()
    expect(vi.getTimerCount()).toBe(armed - 1)
    t.window.show()
    t.winListeners.get('restore')!()
    expect(vi.getTimerCount()).toBe(armed)
    t.window.hide()
    t.winListeners.get('hide')!()
    expect(vi.getTimerCount()).toBe(armed - 1)
  })

  it('stops cleanly: no timers left, the chip is cleared', async () => {
    const t = await start()
    t.dispose()
    expect(lastRemote()).toContain('setRemote(null)')
    expect(ipcOff).toHaveBeenCalled()
    const before = t.wc.executeJavaScript.mock.calls.length
    await vi.advanceTimersByTimeAsync(200_000)
    expect(t.wc.executeJavaScript.mock.calls.length).toBe(before)
  })
})
