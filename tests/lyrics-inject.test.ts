import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/** Injecting the in-page lyrics UI is async (its stylesheet first): late or overlapping injections must not leak. */

const h = vi.hoisted(() => ({ pageCalls: [] as string[], settled: null as null | ((wc: unknown) => void) }))
vi.mock('electron', () => ({ app: { getVersion: () => 'test' }, net: { fetch: vi.fn() }, ipcMain: { on: vi.fn(), removeListener: vi.fn() } }))
vi.mock('../src/main/page-injector', () => ({
  execInPage: (_wc: unknown, code: string) => void h.pageCalls.push(code),
  iife: () => '',
  whenYtmReady: () => () => undefined,
  whenYtmSettled: (_w: unknown, cb: (wc: unknown) => void) => {
    h.settled = cb
    return () => undefined
  }
}))
vi.mock('../src/plugins/lyrics/lrclib', () => ({ fetchLrclib: () => new Promise(() => undefined) }))

import { IDLE_LYRICS, setLyrics } from '../src/main/lyrics-state'
import { PlayerStateStore } from '../src/main/providers/player-store'
import { lyricsPlugin } from '../src/plugins/lyrics'
import { BETTER_LYRICS_CSS } from '../src/plugins/lyrics/better-lyrics/css'
import type { PluginContext } from '../src/plugins/types'

let dir = ''

function setup() {
  const inserted = new Map<string, string>()
  let n = 0
  const wc = {
    isDestroyed: () => false,
    insertCSS: vi.fn(async (css: string) => {
      await new Promise((r) => setTimeout(r, 30))
      const key = `k${++n}`
      inserted.set(key, css)
      return key
    }),
    removeInsertedCSS: vi.fn(async (key: string) => void inserted.delete(key)),
    executeJavaScript: async () => null
  }
  const windows = {
    ytmContents: () => wc,
    broadcast: () => undefined,
    setLyricsMode: vi.fn(),
    openLyrics: vi.fn(),
    toggleLyrics: vi.fn(),
    closeLyrics: vi.fn(),
    lyricsEnabled: false
  }
  let settings: Record<string, unknown> = { ...lyricsPlugin.defaults, fallbackYtm: false }
  const listeners: (() => void)[] = []
  const ctx = {
    services: { windows, store: new PlayerStateStore(), userDataPath: dir, settings: { getPlugin: () => ({}) } },
    settings: {
      get: () => settings,
      set: (patch: Record<string, unknown>) => {
        settings = { ...settings, ...patch }
        listeners.forEach((cb) => cb())
      },
      onChange: (cb: () => void) => void listeners.push(cb)
    },
    setStatus: vi.fn(),
    registerCommands: vi.fn(),
    onAction: vi.fn(),
    log: vi.fn()
  } as unknown as PluginContext
  const sheets = () => [...inserted.values()].filter((c) => c === BETTER_LYRICS_CSS).length
  const bridges = () => h.pageCalls.filter((c) => c.includes('__ytmdBL =')).length
  return { ctx, wc, sheets, bridges }
}

describe('lyrics page injection', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    dir = mkdtempSync(join(tmpdir(), 'ytmd-lyrics-'))
    h.pageCalls.length = 0
    h.settled = null
    setLyrics(IDLE_LYRICS, { broadcast: () => undefined } as never)
  })
  afterEach(() => {
    vi.useRealTimers()
    rmSync(dir, { recursive: true, force: true })
  })

  it('an injection that finishes after the plugin stopped neither re-creates the UI nor keeps its stylesheet', async () => {
    const t = setup()
    const dispose = (await lyricsPlugin.start(t.ctx)) as () => Promise<void>
    h.settled!(t.wc) // the page is up: injection starts (stylesheet pending)
    await dispose()
    await vi.advanceTimersByTimeAsync(100)
    expect(t.sheets()).toBe(0)
    expect(t.bridges()).toBe(0)
  })

  it('overlapping injections leave exactly one stylesheet', async () => {
    const t = setup()
    const dispose = (await lyricsPlugin.start(t.ctx)) as () => Promise<void>
    h.settled!(t.wc)
    h.settled!(t.wc)
    h.settled!(t.wc)
    await vi.advanceTimersByTimeAsync(200)
    expect(t.sheets()).toBe(1)
    expect(t.bridges()).toBe(1)
    await dispose()
    expect(t.sheets()).toBe(0)
  })

  it('turning the page UI off while it is being injected leaves nothing behind', async () => {
    const t = setup()
    const dispose = (await lyricsPlugin.start(t.ctx)) as () => Promise<void>
    h.settled!(t.wc)
    t.ctx.settings.set({ pageUi: false })
    await vi.advanceTimersByTimeAsync(200)
    expect(t.sheets()).toBe(0)
    expect(t.bridges()).toBe(0)
    await dispose()
  })
})
