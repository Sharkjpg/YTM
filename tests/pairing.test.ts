import { afterEach, describe, expect, it, vi } from 'vitest'
import { PlayerStateStore } from '../src/main/providers/player-store'
import { YouTubeMusicProvider } from '../src/main/providers/youtube-music/adapter'
import { ANSWERED_TTL_MS, ARM_TTL_MS, PENDING_TTL_MS, PairingManager, cleanClientName } from '../src/plugins/stream-deck-api/pairing'
import { ALLOWED_COMMANDS, ApiServer, isPublicRoute } from '../src/plugins/stream-deck-api/server'
import { YtmClient } from '../stream-deck-plugin/src/client'
import { PairingController } from '../stream-deck-plugin/src/pairing'
import { unprotectSecret, protectSecret } from '../stream-deck-plugin/src/dpapi'
import { FakeBridge } from './helpers'

const TOKEN = 'a'.repeat(36)

/** A pairing manager with a controllable clock and a prompt the test answers by hand. */
function manager(opts: { token?: string | null } = {}) {
  let now = 1_000_000
  const prompts: { client: string; code: string; answer: (allow: boolean) => void }[] = []
  const m = new PairingManager({
    now: () => now,
    token: () => (opts.token === undefined ? TOKEN : opts.token),
    confirm: (info) => new Promise<boolean>((resolve) => prompts.push({ ...info, answer: resolve }))
  })
  return { m, prompts, advance: (ms: number) => (now += ms) }
}
const flush = (): Promise<void> => new Promise((r) => setImmediate(r))

describe('PairingManager (the user must approve; the token is handed out once, to the asker only)', () => {
  it('shows a prompt with a 4 digit code and hands the token only after "Allow"', async () => {
    const { m, prompts } = manager()
    const r = m.request('Elgato Stream Deck')
    expect(r).toMatchObject({ ok: true, tokenRequired: true, autoApproved: false })
    if (!r.ok || !r.tokenRequired) throw new Error('unexpected')
    expect(r.code).toMatch(/^\d{4}$/)
    expect(prompts).toHaveLength(1)
    expect(prompts[0].code).toBe(r.code) // the prompt and the requester see the same code

    expect(m.status(r.id, r.pollKey)).toEqual({ state: 'pending' }) // nothing is released before the user answers
    prompts[0].answer(true)
    await flush()
    expect(m.status(r.id, r.pollKey)).toEqual({ state: 'approved', token: TOKEN })
    expect(m.status(r.id, r.pollKey)).toBeNull() // exactly once
  })

  it('never gives the outcome or the token to anyone without the poll key', async () => {
    const { m, prompts } = manager()
    const r = m.request('x')
    if (!r.ok || !r.tokenRequired) throw new Error('unexpected')
    prompts[0].answer(true)
    await flush()
    expect(m.status(r.id, 'wrong-key')).toBeNull()
    expect(m.status(r.id, '')).toBeNull()
    expect(m.status('other-id', r.pollKey)).toBeNull()
    expect(m.status(r.id, undefined)).toBeNull()
    expect(m.status(r.id, r.pollKey)).toMatchObject({ state: 'approved' }) // the real holder still can
  })

  it('a denied request yields no token and cools down, then locks out after repeated denials', async () => {
    const { m, prompts, advance } = manager()
    for (let i = 0; i < 3; i++) {
      const r = m.request('x')
      expect(r.ok).toBe(true)
      if (!r.ok || !r.tokenRequired) throw new Error('unexpected')
      prompts[i].answer(false)
      await flush()
      expect(m.status(r.id, r.pollKey)).toEqual({ state: 'denied' })
      expect(m.request('x')).toMatchObject({ ok: false, status: 429 }) // cool-down right after a denial
      advance(i < 2 ? 6_000 : 0) // 5 s cool-down passes for the first two; the third denial locks for a minute
    }
    advance(10_000)
    expect(m.request('x')).toMatchObject({ ok: false, status: 429 }) // still locked out
    advance(61_000)
    expect(m.request('x')).toMatchObject({ ok: true })
  })

  it('allows only one open request, and expires unanswered ones', () => {
    const { m, advance } = manager()
    expect(m.request('x')).toMatchObject({ ok: true })
    expect(m.request('x')).toMatchObject({ ok: false, status: 409 })
    advance(PENDING_TTL_MS + 1)
    expect(m.request('x')).toMatchObject({ ok: true })
  })

  it('a late "Allow" after expiry does not release the token', async () => {
    const { m, prompts, advance } = manager()
    const r = m.request('x')
    if (!r.ok || !r.tokenRequired) throw new Error('unexpected')
    advance(PENDING_TTL_MS + 1)
    prompts[0].answer(true)
    await flush()
    expect(m.status(r.id, r.pollKey)).toBeNull()
  })

  it('an approved request that is never collected is dropped with its token', async () => {
    const { m, prompts, advance } = manager()
    const r = m.request('x')
    if (!r.ok || !r.tokenRequired) throw new Error('unexpected')
    advance(PENDING_TTL_MS - 1_000) // answered just before the prompt would have timed out ...
    prompts[0].answer(true)
    await flush()
    advance(30_000) // ... the poller still gets its own window
    expect(m.status(r.id, r.pollKey)).toEqual({ state: 'approved', token: TOKEN })

    const r2 = m.request('y')
    if (!r2.ok || !r2.tokenRequired) throw new Error('unexpected')
    prompts[1].answer(true)
    await flush()
    advance(ANSWERED_TTL_MS + 1) // nobody came for it
    expect(m.status(r2.id, r2.pollKey)).toBeNull()
    expect((m as unknown as { pending: unknown }).pending).toBeNull()
  })

  it('rate limits request floods', () => {
    const { m, advance } = manager()
    let accepted = 0
    for (let i = 0; i < 12; i++) {
      m.arm() // an approved request leaves nothing pending, so only the rate limit can stop the next one
      if (m.request('x').ok) accepted++
      advance(1_000)
    }
    expect(accepted).toBe(6)
    advance(61_000)
    m.arm()
    expect(m.request('x').ok).toBe(true) // the window slides
  })

  it('"Connect Stream Deck" in the app approves the next request once, for a limited time', async () => {
    const { m, prompts, advance } = manager()
    m.arm()
    expect(m.isArmed()).toBe(true)
    const r = m.request('x')
    if (!r.ok || !r.tokenRequired) throw new Error('unexpected')
    expect(r.autoApproved).toBe(true)
    expect(prompts).toHaveLength(0) // no second prompt: the user already consented in the app
    expect(m.isArmed()).toBe(false) // one-shot
    expect(m.status(r.id, r.pollKey)).toEqual({ state: 'approved', token: TOKEN })

    m.arm()
    advance(ARM_TTL_MS + 1)
    expect(m.isArmed()).toBe(false) // expires on its own
  })

  it('needs no pairing when the API does not require a token', () => {
    expect(manager({ token: null }).m.request('x')).toEqual({ ok: true, tokenRequired: false })
  })

  it('reset() drops anything in flight (a request made against an old token can never receive the new one)', async () => {
    const { m, prompts } = manager()
    const r = m.request('x')
    if (!r.ok || !r.tokenRequired) throw new Error('unexpected')
    m.reset()
    prompts[0].answer(true)
    await flush()
    expect(m.status(r.id, r.pollKey)).toBeNull()
  })

  it('client names are display text only', () => {
    expect(cleanClientName('<img src=x onerror=alert(1)>Stream "Deck"')).toBe('img srcx onerroralert(1)Stream Deck')
    expect(cleanClientName('x'.repeat(200)).length).toBe(40)
    expect(cleanClientName(42)).toBe('A local app')
    expect(cleanClientName('')).toBe('A local app')
  })
})

// --------------------------------------------------------------------------- HTTP surface
let server: ApiServer | null = null
/** Added to the clock the pairing manager sees, so cool-downs can be skipped without sleeping. */
let skew = 0
afterEach(async () => {
  await server?.stop().catch(() => undefined)
  server = null
  skew = 0
})

function build(extra: Partial<ConstructorParameters<typeof ApiServer>[0]> = {}, token: string | null = TOKEN) {
  const bridge = new FakeBridge()
  const store = new PlayerStateStore()
  const provider = new YouTubeMusicProvider(bridge, store)
  provider.handleSnapshot(bridge.snap)
  const prompts: { answer: (allow: boolean) => void; code: string }[] = []
  const pairing = new PairingManager({
    now: () => Date.now() + skew,
    token: () => token,
    confirm: (info) => new Promise<boolean>((resolve) => prompts.push({ code: info.code, answer: resolve }))
  })
  server = new ApiServer({ provider: () => provider, store, port: 0, token, pairing, ...extra })
  return { server, prompts, pairing, provider }
}
const call = (method: 'GET' | 'POST', url: string, headers: Record<string, string> = {}, payload?: unknown) =>
  server!.app.inject({ method, url: `/api/v1${url}`, headers: { 'content-type': 'application/json', ...headers }, payload: payload === undefined ? undefined : JSON.stringify(payload) })

describe('pairing routes: the ONLY requests that work without the token', () => {
  it('lists exactly the three handshake routes as public', () => {
    expect(isPublicRoute('/api/v1/pair/request')).toBe(true)
    expect(isPublicRoute('/api/v1/pair/status?id=1')).toBe(true)
    expect(isPublicRoute('/api/v1/pair/ready')).toBe(true)
    for (const p of ['/api/v1/state', '/api/v1/pair', '/api/v1/pair/', '/api/v1/pair/other', '/api/v1/command', '/api/v1/playlists', '/ws', '/api/v1/pair/request/../state']) {
      expect(isPublicRoute(p), p).toBe(false)
    }
  })

  it('everything else still answers 401 without the token, pairing or not', async () => {
    build()
    for (const [method, url] of [['GET', '/state'], ['POST', '/next'], ['GET', '/playlists'], ['GET', '/extras'], ['POST', '/command'], ['POST', '/seek']] as const) {
      expect((await call(method, url)).statusCode, `${method} ${url}`).toBe(401)
    }
    expect((await call('GET', '/state', { authorization: `Bearer ${TOKEN}` })).statusCode).toBe(200)
  })

  it('refuses browser origins and foreign hosts on the public routes too (no web page can start a pairing)', async () => {
    const { prompts } = build()
    expect((await call('POST', '/pair/request', { origin: 'https://evil.example' }, { client: 'x' })).statusCode).toBe(403)
    expect((await call('POST', '/pair/request', { origin: 'null' }, { client: 'x' })).statusCode).toBe(403)
    expect((await call('POST', '/pair/request', { host: 'evil.example:26538' }, { client: 'x' })).statusCode).toBe(403)
    expect((await call('GET', '/pair/ready', { origin: 'https://evil.example' })).statusCode).toBe(403)
    expect(prompts).toHaveLength(0) // no prompt was ever shown for those
  })

  it('full handshake over HTTP: no token before approval, token exactly once after', async () => {
    const { prompts } = build()
    const req = await call('POST', '/pair/request', {}, { client: 'Elgato Stream Deck' })
    expect(req.statusCode).toBe(200)
    const body = req.json()
    expect(body).toMatchObject({ tokenRequired: true, autoApproved: false })
    expect(JSON.stringify(body)).not.toContain(TOKEN) // the request answer never carries the token

    const poll = (key: string) => call('GET', `/pair/status?id=${body.id}`, { 'x-pair-key': key })
    expect((await poll(body.pollKey)).json()).toEqual({ state: 'pending' })
    expect((await poll('nope')).statusCode).toBe(404)
    prompts[0].answer(true)
    await flush()
    expect((await poll('nope')).statusCode).toBe(404) // a wrong key learns nothing, even after approval
    expect((await poll(body.pollKey)).json()).toEqual({ state: 'approved', token: TOKEN })
    expect((await poll(body.pollKey)).statusCode).toBe(404)
  })

  it('denial returns no token anywhere in the response', async () => {
    const { prompts } = build()
    const body = (await call('POST', '/pair/request', {}, { client: 'x' })).json()
    prompts[0].answer(false)
    await flush()
    const res = await call('GET', `/pair/status?id=${body.id}`, { 'x-pair-key': body.pollKey })
    expect(res.json()).toEqual({ state: 'denied' })
    expect(res.body).not.toContain(TOKEN)
  })

  it('/pair/ready only says whether a pairing window is open', async () => {
    const { pairing } = build()
    expect((await call('GET', '/pair/ready')).json()).toEqual({ armed: false, tokenRequired: true })
    pairing.arm()
    expect((await call('GET', '/pair/ready')).json()).toEqual({ armed: true, tokenRequired: true })
  })

  it('has no pairing routes at all when no pairing manager is attached', async () => {
    const bridge = new FakeBridge()
    const store = new PlayerStateStore()
    const provider = new YouTubeMusicProvider(bridge, store)
    server = new ApiServer({ provider: () => provider, store, port: 0, token: TOKEN })
    expect((await call('GET', '/pair/ready')).statusCode).toBe(401) // still behind the token, and 404 behind that
    expect((await call('GET', '/pair/ready', { authorization: `Bearer ${TOKEN}` })).statusCode).toBe(404)
  })
})

describe('new authenticated endpoints validate everything', () => {
  const auth = { authorization: `Bearer ${TOKEN}` }

  it('/command only runs whitelisted commands', async () => {
    const runCommand = vi.fn(async () => true)
    build({ runCommand, extras: () => ({ mini: { visible: true } }) })
    expect((await call('POST', '/command', auth, { id: 'eq:toggle:bass-boost' })).json()).toEqual({ ok: true, extras: { mini: { visible: true } } })
    expect(runCommand).toHaveBeenCalledWith('eq:toggle:bass-boost')
    for (const id of ['app:quit', 'plugin:disable:stream-deck-api', 'sleep:start:99999', 'eq:preset:../../x', 'app:settings', '', 42, null]) {
      const res = await call('POST', '/command', auth, { id })
      expect(res.statusCode, String(id)).toBe(400)
    }
    expect(runCommand).toHaveBeenCalledTimes(1)
  })

  it('the command whitelist matches exactly what the keys send', () => {
    for (const ok of ['eq:toggle:bass-boost', 'eq:preset:flat', 'sleep:toggle:30', 'sleep:toggle:track', 'sleep:cancel', 'app:mini-player', 'playback:shuffle']) expect(ALLOWED_COMMANDS.test(ok), ok).toBe(true)
    for (const bad of ['app:quit', 'sleep:toggle:7', 'eq:toggle:Bass', 'eq:toggle:', 'playback:like', 'app:mini-player ']) expect(ALLOWED_COMMANDS.test(bad), bad).toBe(false)
  })

  it('/playlists/play only accepts a plain playlist id', async () => {
    const play = vi.fn(async () => true)
    build({ playlists: { list: async () => [{ id: 'PLabc', title: 'Mix' }], play } })
    expect((await call('GET', '/playlists', auth)).json()).toEqual({ playlists: [{ id: 'PLabc', title: 'Mix' }] })
    expect((await call('POST', '/playlists/play', auth, { id: 'PLabc' })).statusCode).toBe(200)
    for (const id of ['', 'a', '"; alert(1);"', 'PL abc', 'x'.repeat(100), 5, null]) {
      expect((await call('POST', '/playlists/play', auth, { id })).statusCode, String(id)).toBe(400)
    }
    expect(play).toHaveBeenCalledTimes(1)
  })

  it('/seek, /shuffle and /repeat work and validate', async () => {
    const { provider } = build()
    expect((await call('POST', '/seek', auth, { time: 30 })).statusCode).toBe(200)
    expect((await call('POST', '/seek', auth, { time: -1 })).statusCode).toBe(400)
    expect((await call('POST', '/seek', auth, { time: 'soon' })).statusCode).toBe(400)
    expect((await call('POST', '/shuffle', auth)).json().state.shuffle).toBe(true)
    expect((await call('POST', '/repeat', auth)).json().state.repeat).toBe('ALL')
    expect(provider.getState().shuffle).toBe(true)
  })
})

// --------------------------------------------------------------------------- real plugin <-> real server
describe('Stream Deck plugin pairs end to end (real controller, real server, no token typed anywhere)', () => {
  function rig(protect: (plain: string) => Promise<string | null>) {
    const ctx = build()
    return ctx
      .server.start()
      .then((port) => {
        const ytm = new YtmClient()
        let saved: Record<string, unknown> = { host: '127.0.0.1', port }
        const controller = new PairingController({
          ytm,
          io: { get: async () => ({ ...saved }), set: async (s) => void (saved = { ...s }) },
          protect,
          pollMs: 20
        })
        ytm.configure({ port })
        return { ...ctx, ytm, controller, port, saved: () => saved }
      })
  }
  const until = async (cond: () => boolean, ms = 4000): Promise<void> => {
    const end = Date.now() + ms
    while (!cond()) {
      if (Date.now() > end) throw new Error('timeout')
      await new Promise((r) => setTimeout(r, 15))
    }
  }

  it('Allow: the plugin connects, and what it stores is the protected blob, not the token', async () => {
    const r = await rig(async (plain) => Buffer.from(`PROTECTED:${plain.split('').reverse().join('')}`).toString('base64'))
    const views: string[] = []
    r.controller.on('view', (v) => views.push(v.state))
    const pairing = r.controller.pair()
    await until(() => r.prompts.length === 1 && r.controller.current.state === 'waiting') // the response must reach the client first
    expect(r.controller.current).toMatchObject({ state: 'waiting', code: r.prompts[0].code }) // the code the user compares
    r.prompts[0].answer(true)
    expect(await pairing).toMatchObject({ state: 'connected', encrypted: true })
    expect(JSON.stringify(r.saved())).not.toContain(TOKEN)
    expect(r.saved()).toMatchObject({ token: '' })
    expect(String(r.saved()['tokenEnc']).length).toBeGreaterThan(20)
    await until(() => r.ytm.connected && r.ytm.state !== null) // and the stored credentials really work
    expect(views).toContain('waiting')
    r.ytm.dispose()
  })

  it('Deny: nothing is stored and the plugin stays unconnected', async () => {
    const r = await rig(async () => 'blob')
    const pairing = r.controller.pair()
    await until(() => r.prompts.length === 1)
    r.prompts[0].answer(false)
    expect(await pairing).toMatchObject({ state: 'denied' })
    expect(r.saved()).toEqual({ host: '127.0.0.1', port: r.port })
    expect(r.ytm.connected).toBe(false)
    r.ytm.dispose()
  })

  it('without DPAPI the token is kept as before and the user is told it is unencrypted', async () => {
    const r = await rig(async () => null)
    const pairing = r.controller.pair()
    await until(() => r.prompts.length === 1)
    r.prompts[0].answer(true)
    expect(await pairing).toMatchObject({ state: 'connected', encrypted: false })
    expect(r.saved()).toMatchObject({ token: TOKEN, tokenEnc: '' })
    r.ytm.dispose()
  })

  it('a regenerated token is detected as unauthorized, so the plugin knows to pair again', async () => {
    const r = await rig(async () => 'blob-blob-blob-blob-blob')
    const seen: string[] = []
    r.ytm.on('unauthorized', () => seen.push('unauthorized'))
    r.ytm.configure({ port: r.port, token: 'an-old-token' })
    await until(() => seen.length > 0)
    expect(r.ytm.unauthorized).toBe(true)
    expect(r.ytm.connected).toBe(false)
    r.ytm.dispose()
  })

  it('an open "Connect Stream Deck" window pairs with no second prompt', async () => {
    const r = await rig(async (p) => `b64:${p}`.padEnd(30, '='))
    r.pairing.arm()
    const view = await r.controller.pair()
    expect(view.state).toBe('connected')
    expect(r.prompts).toHaveLength(0)
    r.ytm.dispose()
  })
})

describe('the plugin pairs quietly by itself (tick loop), without nagging', () => {
  async function rigTick() {
    const ctx = build()
    const port = await ctx.server.start()
    const ytm = new YtmClient()
    let saved: Record<string, unknown> = { host: '127.0.0.1', port }
    const controller = new PairingController({
      ytm,
      io: { get: async () => ({ ...saved }), set: async (s) => void (saved = { ...s }) },
      protect: async () => 'protected-blob-protected-blob',
      pollMs: 20
    })
    ytm.configure({ port })
    return { ...ctx, ytm, controller, port, saved: () => saved }
  }
  const wait = async (cond: () => boolean, ms = 4000): Promise<void> => {
    const end = Date.now() + ms
    while (!cond()) {
      if (Date.now() > end) throw new Error('timeout')
      await new Promise((r) => setTimeout(r, 15))
    }
  }

  it('asks exactly once when the app is reachable and the plugin has no token, and stays quiet after a denial', async () => {
    const r = await rigTick()
    const first = r.controller.tick()
    await wait(() => r.prompts.length === 1)
    r.prompts[0].answer(false)
    await first
    expect(r.controller.current.state).toBe('denied')
    for (let i = 0; i < 4; i++) await r.controller.tick() // the 4 s timer would call this over and over
    expect(r.prompts).toHaveLength(1) // no second prompt: the user said no
    r.ytm.dispose()
  })

  it('pairs at once when the user opens the "Connect Stream Deck" window in the app, even after a denial', async () => {
    const r = await rigTick()
    const first = r.controller.tick()
    await wait(() => r.prompts.length === 1)
    r.prompts[0].answer(false)
    await first
    skew = 6_000 // past the 5 s cool-down after a denial (in real use the 4 s tick simply retries)
    r.pairing.arm()
    await r.controller.tick()
    expect(r.controller.current.state).toBe('connected')
    expect(r.prompts).toHaveLength(1) // approved by the in-app click, not by a second prompt
    r.ytm.dispose()
  })

  it('reports "offline" while the app is not running, and does nothing else', async () => {
    const ytm = new YtmClient()
    ytm.configure({ port: 1 }) // nothing listens there
    let saved: Record<string, unknown> = {}
    const controller = new PairingController({ ytm, io: { get: async () => saved, set: async (s) => void (saved = s) }, pollMs: 10 })
    await controller.tick()
    expect(controller.current.state).toBe('offline')
    expect(saved).toEqual({})
    ytm.dispose()
  })

  it('does not ask again while a saved token exists and the app is merely not reachable', async () => {
    const r = await rigTick()
    r.ytm.configure({ port: r.port, token: 'old-saved-token' }) // wrong token: the app answers 401
    await wait(() => r.ytm.unauthorized)
    r.ytm.configure({ port: 1, token: 'old-saved-token' }) // app gone: token present, not rejected
    await r.controller.tick()
    expect(r.prompts).toHaveLength(0)
    r.ytm.dispose()
  })
})

describe('Windows DPAPI protection of the stored token', () => {
  it.runIf(process.platform === 'win32')('round-trips, and the blob does not contain the secret', async () => {
    const secret = 'super-secret-token-0123456789abcdef'
    const blob = await protectSecret(secret)
    expect(blob).toBeTruthy()
    expect(Buffer.from(blob!, 'base64').toString('latin1')).not.toContain(secret)
    expect(blob).not.toContain(secret)
    expect(await unprotectSecret(blob!)).toBe(secret)
  }, 30_000)

  it('rejects malformed blobs without spawning anything', async () => {
    expect(await unprotectSecret('not base64 !!')).toBeNull()
    expect(await unprotectSecret("'; Remove-Item -Recurse C:\\ #")).toBeNull()
  })
})
