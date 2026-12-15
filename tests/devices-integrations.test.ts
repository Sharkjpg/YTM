import { beforeEach, describe, expect, it, vi } from 'vitest'

const opened: string[] = []
let clip = ''
vi.mock('electron', () => ({ clipboard: { readText: () => clip }, ipcMain: { on: vi.fn(), removeListener: vi.fn() } }))
vi.mock('../src/main/security/external', () => ({ openExternalSafe: (url: string) => (opened.push(url), true) }))
vi.mock('../src/plugins/discord/rpc', async (orig) => {
  const real = await orig<typeof import('../src/plugins/discord/rpc')>()
  return {
    ...real,
    DiscordRpc: class {
      constructor(
        public id: string,
        private onStatus: (s: 'connecting' | 'connected' | 'waiting') => void
      ) {}
      start(): void {
        this.onStatus('connecting')
      }
      stop(): void {}
      setActivity(): void {}
    }
  }
})

import { PlayerStateStore } from '../src/main/providers/player-store'
import { DEVELOPER_PORTAL_URL, parseApplicationId } from '../src/plugins/discord/app-id'
import { discordPlugin } from '../src/plugins/discord'
import { streamDeckApiPlugin } from '../src/plugins/stream-deck-api'
import { isSafeExternalUrl } from '../src/main/security/validators'
import { STREAM_DECK_PLUGIN_URL } from '../src/shared/constants'
import type { PluginContext } from '../src/plugins/types'

describe('parseApplicationId', () => {
  const ID = '123456789012345678'
  it('accepts the bare id, with whitespace or quotes around it', () => {
    expect(parseApplicationId(ID)).toEqual({ ok: true, id: ID })
    expect(parseApplicationId(`  ${ID}\r\n`)).toEqual({ ok: true, id: ID })
    expect(parseApplicationId(`"${ID}"`)).toEqual({ ok: true, id: ID })
  })
  it('accepts the application page address from the developer portal', () => {
    expect(parseApplicationId(`https://discord.com/developers/applications/${ID}/information`)).toEqual({ ok: true, id: ID })
    expect(parseApplicationId(`https://discord.com/developers/applications/${ID}`)).toEqual({ ok: true, id: ID })
  })
  it('explains every rejection', () => {
    for (const bad of [undefined, '', '   ', 'hello', '1234', '123456789012345678901234', 'https://evil.example/developers/applications/' + ID, 'x'.repeat(5000)]) {
      const r = parseApplicationId(bad)
      expect(r.ok).toBe(false)
      if (!r.ok) expect(r.reason.length).toBeGreaterThan(10)
    }
  })
  it('does not pick an id out of the middle of other text', () => {
    expect(parseApplicationId(`my id is ${ID} ok`).ok).toBe(false)
  })
})

function discordHarness(initial = '') {
  let settings: Record<string, unknown> = { ...discordPlugin.defaults, clientId: initial }
  const listeners: ((next: Record<string, unknown>, prev: Record<string, unknown>) => void)[] = []
  let status: Record<string, unknown> = {}
  let handler: ((id: string) => void | Promise<void>) | null = null
  const ctx = {
    services: { store: new PlayerStateStore() },
    settings: {
      get: () => settings,
      set: (patch: Record<string, unknown>) => {
        const prev = settings
        settings = { ...settings, ...patch }
        listeners.forEach((cb) => cb(settings, prev))
      },
      onChange: (cb: (typeof listeners)[number]) => void listeners.push(cb)
    },
    setStatus: (s: Record<string, unknown>) => void (status = s),
    registerCommands: vi.fn(),
    onAction: (h: (id: string) => void | Promise<void>) => void (handler = h),
    log: vi.fn()
  } as unknown as PluginContext
  return { ctx, settings: () => settings, status: () => status, act: async (id: string) => handler?.(id) }
}

describe('Discord Rich Presence: connection helpers', () => {
  beforeEach(() => {
    opened.length = 0
    clip = ''
  })

  it('declares both buttons next to the Application ID field', () => {
    const keys = discordPlugin.fields.map((f) => f.key)
    expect(keys.indexOf('openPortal')).toBeGreaterThanOrEqual(0)
    expect(keys.indexOf('pasteId')).toBeGreaterThanOrEqual(0)
    expect(keys.indexOf('pasteId')).toBeLessThan(keys.indexOf('clientId'))
    expect(discordPlugin.fields.find((f) => f.key === 'openPortal')).toMatchObject({ type: 'action', actionId: 'open-portal' })
    expect(discordPlugin.fields.find((f) => f.key === 'pasteId')).toMatchObject({ type: 'action', actionId: 'paste-id' })
  })

  it('"Open Discord Developer Portal" opens exactly the portal address', async () => {
    const h = discordHarness()
    await discordPlugin.start(h.ctx)
    await h.act('open-portal')
    expect(opened).toEqual(['https://discord.com/developers/applications'])
    expect(DEVELOPER_PORTAL_URL).toBe('https://discord.com/developers/applications')
    expect(String(h.status()['notice'])).toMatch(/Opened/)
  })

  it('"Paste Application ID" saves a valid id, reconnects and says so', async () => {
    const h = discordHarness()
    await discordPlugin.start(h.ctx)
    expect(String(h.status()['state'])).toMatch(/paste/i)
    clip = ' 123456789012345678 '
    await h.act('paste-id')
    expect(h.settings()['clientId']).toBe('123456789012345678')
    expect(h.status()['noticeTone']).toBe('ok')
    expect(String(h.status()['notice'])).toContain('123456789012345678')
    expect(String(h.status()['state'])).toMatch(/Connecting|Waiting|Connected/)
  })

  it('"Paste Application ID" refuses junk, keeps the old id and shows why', async () => {
    const h = discordHarness('987654321098765432')
    await discordPlugin.start(h.ctx)
    for (const junk of ['', 'hello world', '12345']) {
      clip = junk
      await h.act('paste-id')
      expect(h.settings()['clientId']).toBe('987654321098765432')
      expect(h.status()['noticeTone']).toBe('error')
      expect(String(h.status()['notice']).length).toBeGreaterThan(10)
    }
  })

  it('pasting the id that is already set is a harmless no-op', async () => {
    const h = discordHarness('987654321098765432')
    await discordPlugin.start(h.ctx)
    clip = '987654321098765432'
    await h.act('paste-id')
    expect(h.settings()['clientId']).toBe('987654321098765432')
    expect(String(h.status()['notice'])).toMatch(/already/)
  })
})

describe('Stream Deck: download the plugin', () => {
  it('has a download button that opens the latest-release asset in the browser', async () => {
    expect(streamDeckApiPlugin.fields.find((f) => f.key === 'download')).toMatchObject({ type: 'action', actionId: 'download-plugin', label: 'Download Stream Deck Plugin' })
    expect(STREAM_DECK_PLUGIN_URL).toBe('https://github.com/Sharkjpg/YTM/releases/latest/download/com.ytmdesktop.streamdeck.streamDeckPlugin')
    expect(isSafeExternalUrl(STREAM_DECK_PLUGIN_URL)).toBe(true) // https only, so the guarded opener accepts it

    let handler: ((id: string) => void | Promise<void>) | null = null
    const ctx = {
      services: {
        windows: { askPairing: vi.fn(), isMiniVisible: () => false },
        commands: { run: vi.fn() },
        plugins: { list: () => [] },
        providers: { active: () => null },
        store: new PlayerStateStore(),
        appVersion: 'test'
      },
      settings: { get: () => ({ port: 0, requireToken: true, token: 'x'.repeat(36) }), set: vi.fn(), onChange: vi.fn() },
      setStatus: vi.fn(),
      registerCommands: vi.fn(),
      onAction: (h: (id: string) => void | Promise<void>) => void (handler = h),
      log: vi.fn()
    } as unknown as PluginContext
    opened.length = 0
    const dispose = (await streamDeckApiPlugin.start(ctx)) as () => Promise<void>
    await handler!('download-plugin')
    expect(opened).toEqual([STREAM_DECK_PLUGIN_URL])
    await dispose()
  })
})
