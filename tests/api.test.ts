import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import { PlayerStateStore } from '../src/main/providers/player-store'
import { YouTubeMusicProvider } from '../src/main/providers/youtube-music/adapter'
import { ApiServer, checkAccess } from '../src/plugins/stream-deck-api/server'
import { FakeBridge } from './helpers'

let bridge: FakeBridge
let store: PlayerStateStore
let provider: YouTubeMusicProvider
let server: ApiServer

const make = (token?: string): ApiServer =>
  new ApiServer({ provider: () => provider, store, port: 0, token, version: 'test' })

beforeEach(() => {
  bridge = new FakeBridge()
  store = new PlayerStateStore()
  provider = new YouTubeMusicProvider(bridge, store)
  provider.handleSnapshot(bridge.snap)
  server = make()
})

afterEach(async () => {
  await server.stop().catch(() => undefined)
})

const post = (path: string, payload?: unknown, headers: Record<string, string> = {}) =>
  server.app.inject({
    method: 'POST',
    url: `/api/v1${path}`,
    headers: { 'content-type': 'application/json', ...headers },
    payload: payload === undefined ? undefined : JSON.stringify(payload)
  })

describe('REST API', () => {
  it('GET /state returns the full now-playing state (volume 0..100)', async () => {
    const res = await server.app.inject({ method: 'GET', url: '/api/v1/state' })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({
      title: 'Song',
      artist: 'Artist',
      album: 'Album',
      volume: 40,
      isMuted: false,
      isPlaying: false,
      likeState: 'INDIFFERENT',
      activeProvider: 'youtube-music'
    })
    expect(res.json().artworkUrl).toContain('googleusercontent')
  })

  it.each([
    ['/play', 'play'],
    ['/pause', 'pause'],
    ['/toggle-play', 'toggle'],
    ['/next', 'next'],
    ['/previous', 'previous'],
    ['/mute', 'mute'],
    ['/unmute', 'unmute'],
    ['/like', 'like'],
    ['/dislike', 'dislike']
  ])('POST %s -> bridge command %s', async (path, command) => {
    const res = await post(path)
    expect(res.statusCode).toBe(200)
    expect(res.json().ok).toBe(true)
    expect(bridge.calls.map((c) => c.type)).toContain(command)
  })

  it('POST /toggle-mute toggles and keeps the volume', async () => {
    let res = await post('/toggle-mute')
    expect(res.json().state).toMatchObject({ isMuted: true, volume: 40 })
    res = await post('/toggle-mute')
    expect(res.json().state).toMatchObject({ isMuted: false, volume: 40 })
  })

  it('POST /volume sets an absolute 0..100 volume', async () => {
    const res = await post('/volume', { volume: 73 })
    expect(res.statusCode).toBe(200)
    expect(res.json().state.volume).toBe(73)
    expect((await server.app.inject({ method: 'GET', url: '/api/v1/state' })).json().volume).toBe(73)
  })

  it('POST /volume rejects out-of-range or invalid values', async () => {
    for (const body of [{ volume: 101 }, { volume: -1 }, { volume: 'loud' }, {}, { volume: null }]) {
      const res = await post('/volume', body)
      expect(res.statusCode, JSON.stringify(body)).toBe(400)
    }
  })

  it('POST /volume/up and /volume/down use the same scale and default step 5', async () => {
    expect((await post('/volume/up', { step: 10 })).json().state.volume).toBe(50)
    expect((await post('/volume/up')).json().state.volume).toBe(55)
    expect((await post('/volume/down', { step: 20 })).json().state.volume).toBe(35)
    expect((await post('/volume/down')).json().state.volume).toBe(30)
    expect((await post('/volume/down', { step: 0 })).statusCode).toBe(400)
  })

  it('returns 503 when the player is not ready', async () => {
    bridge.ready = false
    const res = await post('/play')
    expect(res.statusCode).toBe(503)
  })

  it('returns 400 for invalid JSON', async () => {
    const res = await server.app.inject({
      method: 'POST',
      url: '/api/v1/volume',
      headers: { 'content-type': 'application/json' },
      payload: '{nope'
    })
    expect(res.statusCode).toBe(400)
  })
})

describe('access control', () => {
  it('rejects non-loopback Host headers (DNS rebinding)', async () => {
    const res = await server.app.inject({ method: 'GET', url: '/api/v1/state', headers: { host: 'evil.example.com' } })
    expect(res.statusCode).toBe(403)
  })

  it('rejects browser origins (drive-by requests from web pages)', async () => {
    const res = await post('/next', undefined, { origin: 'https://evil.example.com' })
    expect(res.statusCode).toBe(403)
    expect(bridge.calls).toHaveLength(0)
  })

  it('enforces the bearer token when configured', async () => {
    await server.stop()
    server = make('s3cret')
    expect((await server.app.inject({ method: 'GET', url: '/api/v1/state' })).statusCode).toBe(401)
    expect(
      (await server.app.inject({ method: 'GET', url: '/api/v1/state', headers: { authorization: 'Bearer wrong' } })).statusCode
    ).toBe(401)
    expect(
      (await server.app.inject({ method: 'GET', url: '/api/v1/state', headers: { authorization: 'Bearer s3cret' } })).statusCode
    ).toBe(200)
  })

  it('checkAccess unit: allows loopback hosts only', () => {
    expect(checkAccess({ host: '127.0.0.1:26538' }, '/', null).ok).toBe(true)
    expect(checkAccess({ host: 'localhost:26538' }, '/', null).ok).toBe(true)
    expect(checkAccess({ host: '[::1]:26538' }, '/', null).ok).toBe(true)
    expect(checkAccess({ host: '192.168.1.5:26538' }, '/', null).ok).toBe(false)
  })

  it('refuses to bind to a non-loopback interface', async () => {
    const bad = new ApiServer({ provider: () => provider, store, port: 0, host: '0.0.0.0' })
    await expect(bad.start()).rejects.toThrow(/loopback/)
    await bad.stop().catch(() => undefined)
  })
})

describe('WebSocket /ws', () => {
  const connect = async (url: string, opts?: WebSocket.ClientOptions) => {
    const ws = new WebSocket(url, opts)
    const messages: { type: string; data: any }[] = []
    ws.on('message', (d) => messages.push(JSON.parse(d.toString())))
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve())
      ws.once('error', reject)
      ws.once('unexpected-response', (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)))
    })
    return { ws, messages }
  }
  const waitFor = async (cond: () => boolean, ms = 2000) => {
    const end = Date.now() + ms
    while (!cond()) {
      if (Date.now() > end) throw new Error('timeout')
      await new Promise((r) => setTimeout(r, 10))
    }
  }

  it('sends the current state on connect and pushes live changes instantly', async () => {
    const port = await server.start()
    const { ws, messages } = await connect(`ws://127.0.0.1:${port}/ws`)
    await waitFor(() => messages.length >= 1)
    expect(messages[0]).toMatchObject({ type: 'state', data: { title: 'Song', volume: 40 } })

    await provider.setVolume(80)
    await waitFor(() => messages.some((m) => m.type === 'state' && m.data.volume === 80))

    await provider.mute()
    await waitFor(() => messages.some((m) => m.type === 'state' && m.data.isMuted === true))

    await provider.play()
    await waitFor(() => messages.some((m) => m.type === 'state' && m.data.isPlaying === true))

    provider.handleSnapshot({ ...bridge.snap, title: 'Next Song' })
    await waitFor(() => messages.some((m) => m.data?.title === 'Next Song'))
    ws.close()
  })

  it('REST commands made over HTTP reach WebSocket clients', async () => {
    const port = await server.start()
    const { ws, messages } = await connect(`ws://127.0.0.1:${port}/ws`)
    const res = await fetch(`http://127.0.0.1:${port}/api/v1/volume`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ volume: 11 })
    })
    expect(res.status).toBe(200)
    await waitFor(() => messages.some((m) => m.data?.volume === 11))
    ws.close()
  })

  it('reports the client count', async () => {
    const counts: number[] = []
    server.onClientsChanged = (n) => counts.push(n)
    const port = await server.start()
    const { ws } = await connect(`ws://127.0.0.1:${port}/ws`)
    await waitFor(() => server.clientCount === 1)
    ws.close()
    await waitFor(() => server.clientCount === 0)
    expect(counts).toContain(1)
  })

  it('drops a client that sends a frame over maxPayload without an uncaught error', async () => {
    const uncaught: unknown[] = []
    const onUncaught = (err: unknown) => uncaught.push(err)
    process.on('uncaughtException', onUncaught)
    try {
      const port = await server.start()
      const { ws } = await connect(`ws://127.0.0.1:${port}/ws`)
      await waitFor(() => server.clientCount === 1)
      const closed = new Promise<void>((resolve) => ws.once('close', () => resolve()))
      ws.on('error', () => undefined)
      ws.send('x'.repeat(64 * 1024))
      await closed
      await waitFor(() => server.clientCount === 0)
      await new Promise((r) => setTimeout(r, 50))
      expect(uncaught).toEqual([])
      // The server keeps serving afterwards.
      const again = await connect(`ws://127.0.0.1:${port}/ws`)
      again.ws.close()
    } finally {
      process.off('uncaughtException', onUncaught)
    }
  })

  it('rejects browser origins and bad tokens on upgrade', async () => {
    await server.stop()
    server = make('tok')
    const port = await server.start()
    await expect(connect(`ws://127.0.0.1:${port}/ws`)).rejects.toThrow()
    await expect(connect(`ws://127.0.0.1:${port}/ws`, { headers: { Authorization: 'Bearer nope' } })).rejects.toThrow()
    await expect(
      connect(`ws://127.0.0.1:${port}/ws`, { headers: { Authorization: 'Bearer tok', Origin: 'https://evil.example' } })
    ).rejects.toThrow()
    const ok = await connect(`ws://127.0.0.1:${port}/ws`, { headers: { Authorization: 'Bearer tok' } })
    ok.ws.close()
  })
})

describe('POST /lyrics/toggle', () => {
  it('is 404 while the lyrics plugin is off and toggles it when on', async () => {
    expect((await post('/lyrics/toggle')).statusCode).toBe(404)
    let toggles = 0
    await server.stop()
    server = new ApiServer({ provider: () => provider, store, port: 0, onToggleLyrics: () => (toggles++, true) })
    const res = await post('/lyrics/toggle')
    expect(res.statusCode).toBe(200)
    expect(res.json().ok).toBe(true)
    expect(toggles).toBe(1)
  })
})
