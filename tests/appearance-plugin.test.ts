import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const fetched: { url: string; signal: unknown }[] = []
vi.mock('electron', () => ({
  dialog: {},
  shell: {},
  net: {
    fetch: vi.fn(async (url: string, init?: { signal?: unknown }) => {
      fetched.push({ url, signal: init?.signal })
      return { ok: true, headers: new Map(), arrayBuffer: async () => new ArrayBuffer(8) }
    })
  },
  nativeImage: {
    createFromBuffer: () => ({
      isEmpty: () => false,
      resize: () => ({ getSize: () => ({ width: 1, height: 1 }), toBitmap: () => Buffer.from([40, 80, 200, 255]) })
    })
  }
}))
const exec: string[] = []
let ready: ((wc: unknown) => void) | null = null
vi.mock('../src/main/page-injector', () => ({
  execInPage: (_wc: unknown, code: string) => void exec.push(code),
  whenYtmReady: (_w: unknown, cb: (wc: unknown) => void) => {
    ready = cb
    return () => undefined
  }
}))
vi.mock('../src/main/appearance-state', () => ({ setRendererVars: vi.fn() }))
vi.mock('../src/main/security/protocols', () => ({ backgroundsDir: (p: string) => join(p, 'backgrounds') }))

import { PlayerStateStore } from '../src/main/providers/player-store'
import { appearancePlugin, smallArtworkUrl } from '../src/plugins/appearance'
import type { PluginContext } from '../src/plugins/types'

function harness(initial: Record<string, unknown> = {}) {
  let settings: Record<string, unknown> = { ...appearancePlugin.defaults, ...initial }
  const listeners: ((n: Record<string, unknown>, p: Record<string, unknown>) => void)[] = []
  const inserted = new Map<string, string>()
  let n = 0
  const shortExec: string[] = []
  const wc = {
    isDestroyed: () => false,
    insertCSS: vi.fn(async (css: string) => {
      await new Promise((r) => setTimeout(r, 5))
      const key = `k${++n}`
      inserted.set(key, css)
      return key
    }),
    removeInsertedCSS: vi.fn(async (key: string) => {
      await new Promise((r) => setTimeout(r, 5))
      inserted.delete(key)
    }),
    executeJavaScript: vi.fn(async (code: string) => (shortExec.push(code), true))
  }
  const store = new PlayerStateStore()
  const ctx = {
    services: { windows: { ytmContents: () => wc, mainWindow: null }, store, userDataPath: mkdtempSync(join(tmpdir(), 'ytmd-app-')) },
    settings: {
      get: () => settings,
      set: (patch: Record<string, unknown>) => {
        const prev = settings
        settings = { ...settings, ...patch }
        for (const cb of listeners) cb(settings, prev)
      },
      onChange: (cb: (n: Record<string, unknown>, p: Record<string, unknown>) => void) => void listeners.push(cb)
    },
    setStatus: vi.fn(),
    registerCommands: vi.fn(),
    onAction: vi.fn(),
    log: vi.fn()
  } as unknown as PluginContext
  return { ctx, wc, store, inserted, shortExec }
}
const settle = () => new Promise((r) => setTimeout(r, 80))

describe('Appearance plugin', () => {
  beforeEach(() => {
    exec.length = 0
    fetched.length = 0
    ready = null
  })

  it('keeps one copy of the custom CSS: unchanged text is not re-inserted, overlapping changes leave no stray copy', async () => {
    const h = harness({ customCss: 'a { color: red }' })
    const dispose = (await appearancePlugin.start(h.ctx)) as () => Promise<void>
    ready!(h.wc)
    await settle()
    const custom = () => [...h.inserted.values()].filter((c) => c.startsWith('a {') || c.startsWith('b {'))
    expect(custom()).toEqual(['a { color: red }'])
    const inserts = h.wc.insertCSS.mock.calls.length
    h.ctx.settings.set({ blur: 10 }) // anything but the CSS
    await settle()
    expect(h.wc.insertCSS.mock.calls.length).toBe(inserts)
    h.ctx.settings.set({ customCss: 'b { color: blue }' })
    h.ctx.settings.set({ customCss: 'a { color: red }' })
    h.ctx.settings.set({ customCss: 'b { color: blue }' })
    await settle()
    expect(custom()).toEqual(['b { color: blue }'])
    await dispose()
    expect(custom()).toEqual([])
  })

  it('sends the theme script once per page load, then only the values', async () => {
    const h = harness()
    const dispose = (await appearancePlugin.start(h.ctx)) as () => Promise<void>
    ready!(h.wc)
    await settle()
    expect(exec.filter((c) => c.includes('__ytmdTheme ='))).toHaveLength(1)
    h.ctx.settings.set({ blur: 12 })
    await settle()
    expect(exec.filter((c) => c.includes('__ytmdTheme ='))).toHaveLength(1)
    expect(h.shortExec.at(-1)).toContain('__ytmdTheme.set(')
    ready!(h.wc) // a full reload loses the script: it is sent again
    await settle()
    expect(exec.filter((c) => c.includes('__ytmdTheme ='))).toHaveLength(2)
    await dispose()
  })

  it('reads album colors from a small thumbnail, with a timeout', async () => {
    const h = harness({ mode: 'album' })
    const dispose = (await appearancePlugin.start(h.ctx)) as () => Promise<void>
    h.store.update({ artworkUrl: 'https://lh3.googleusercontent.com/abc=w544-h544-l90-rj' })
    await settle()
    expect(fetched.map((f) => f.url)).toEqual(['https://lh3.googleusercontent.com/abc=w64-h64-l90-rj'])
    expect(fetched[0].signal).toBeInstanceOf(AbortSignal)
    await dispose()
  })

  it('smallArtworkUrl only rewrites Google image CDN sizes', () => {
    expect(smallArtworkUrl('https://yt3.ggpht.com/x=s1200')).toBe('https://yt3.ggpht.com/x=w64-h64-l90-rj')
    expect(smallArtworkUrl('https://i.ytimg.com/vi/abc/hqdefault.jpg')).toBe('https://i.ytimg.com/vi/abc/hqdefault.jpg')
    expect(smallArtworkUrl('not a url')).toBe('not a url')
  })
})
