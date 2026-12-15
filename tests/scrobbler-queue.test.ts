import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  requests: [] as { url: string; body: string }[],
  answer: (() => Promise.reject(new Error('offline'))) as (url: string, body: string) => Promise<unknown>
}))
vi.mock('electron', () => ({
  net: {
    fetch: (url: string, init: { body: string }) => {
      h.requests.push({ url, body: String(init.body) })
      return h.answer(url, String(init.body))
    }
  }
}))

import { PlayerStateStore } from '../src/main/providers/player-store'
import { scrobblerPlugin } from '../src/plugins/scrobbler'
import { QUEUE_CAP, ScrobbleQueue } from '../src/plugins/scrobbler/queue'
import { buildListenBrainzBatchPayload } from '../src/plugins/scrobbler/services'
import type { PluginContext } from '../src/plugins/types'

const ok = (json: unknown = {}) => Promise.resolve({ ok: true, status: 200, json: async () => json })
const track = (n: number) => ({ videoId: `vid${String(n).padStart(8, '0')}`, title: `Song ${n}`, artist: 'Artist', album: '', duration: 180 })

let dir = ''
function harness(extra: Record<string, unknown> = {}) {
  let settings: Record<string, unknown> = { ...scrobblerPlugin.defaults, lastfmApiKey: 'key', lastfmSecret: 'secret', lastfmSession: 'sk', ...extra }
  const listeners: (() => void)[] = []
  const store = new PlayerStateStore()
  const ctx = {
    services: { store, userDataPath: dir },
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
  return { ctx, store, settings: () => settings }
}
/** Plays a 3-minute track past the scrobble point (half of it). */
function listen(store: PlayerStateStore, n: number): void {
  const t = track(n)
  store.update({ hasTrack: true, isAd: false, videoId: t.videoId, title: t.title, artist: t.artist, album: '', duration: 180, currentTime: 0, isPlaying: true })
  for (let s = 2; s <= 100; s += 2) store.update({ currentTime: s }) // listening time is counted in small steps
}
const scrobbleRequests = () => h.requests.filter((r) => r.url.includes('audioscrobbler') && r.body.includes('method=track.scrobble'))

describe('scrobble retry queue', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    dir = mkdtempSync(join(tmpdir(), 'ytmd-scrobble-'))
    h.requests.length = 0
    h.answer = () => Promise.reject(new Error('offline'))
  })
  afterEach(() => {
    vi.useRealTimers()
    rmSync(dir, { recursive: true, force: true })
  })

  it('keeps scrobbles made offline across a restart and sends them in one Last.fm batch once online', async () => {
    const a = harness()
    const disposeA = (await scrobblerPlugin.start(a.ctx)) as () => void
    listen(a.store, 1)
    listen(a.store, 2)
    await vi.advanceTimersByTimeAsync(10)
    expect(scrobbleRequests()).toHaveLength(2)
    disposeA()
    const file = join(dir, 'scrobble-queue.json')
    expect(JSON.parse(readFileSync(file, 'utf8'))).toHaveLength(2)

    h.answer = () => ok()
    h.requests.length = 0
    const b = harness()
    const disposeB = (await scrobblerPlugin.start(b.ctx)) as () => void
    await vi.advanceTimersByTimeAsync(61_000) // the retry timer
    const batch = scrobbleRequests()
    expect(batch).toHaveLength(1)
    const body = new URLSearchParams(batch[0].body)
    expect(body.get('track[0]')).toBe('Song 1')
    expect(body.get('track[1]')).toBe('Song 2')
    expect(body.get('api_sig')).toMatch(/^[0-9a-f]{32}$/)
    expect(existsSync(file)).toBe(false) // delivered: nothing left on disk
    disposeB()
  })

  it('a request that gets through sends the backlog right away; retries back off while still offline', async () => {
    const t = harness()
    const dispose = (await scrobblerPlugin.start(t.ctx)) as () => void
    listen(t.store, 1)
    await vi.advanceTimersByTimeAsync(10)
    h.requests.length = 0
    await vi.advanceTimersByTimeAsync(61_000) // first retry: still offline
    await vi.advanceTimersByTimeAsync(61_000) // the next one waits longer
    expect(scrobbleRequests()).toHaveLength(1)
    h.answer = () => ok()
    listen(t.store, 2) // online again: this scrobble goes through ...
    await vi.advanceTimersByTimeAsync(10)
    const sent = scrobbleRequests().map((r) => new URLSearchParams(r.body))
    expect(sent.some((b) => b.get('track[0]') === 'Song 1')).toBe(true) // ... and the queued one follows at once
    dispose()
  })

  it('a refused request (other 4xx) is not retried forever', async () => {
    h.answer = () => Promise.resolve({ ok: false, status: 400, json: async () => ({}) })
    const t = harness()
    const dispose = (await scrobblerPlugin.start(t.ctx)) as () => void
    listen(t.store, 1)
    await vi.advanceTimersByTimeAsync(10)
    expect(existsSync(join(dir, 'scrobble-queue.json'))).toBe(false)
    dispose()
  })

  it('is bounded and drops the oldest first', () => {
    const q = new ScrobbleQueue(join(dir, 'q.json'))
    for (let i = 0; i < QUEUE_CAP + 20; i++) q.add({ service: 'lastfm', track: track(i), startedAt: 1_700_000_000 + i })
    expect(q.size).toBe(QUEUE_CAP)
    expect(q.take('lastfm', 1)[0].track.title).toBe('Song 20')
    expect(new ScrobbleQueue(join(dir, 'q.json')).size).toBe(QUEUE_CAP) // persisted
  })

  it('ignores a damaged or foreign queue file', () => {
    const file = join(dir, 'bad.json')
    writeFileSync(file, JSON.stringify([{ service: 'evil', track: {} }, { service: 'lastfm', track: track(1), startedAt: 5 }, 'x']))
    const q = new ScrobbleQueue(file)
    expect(q.size).toBe(1)
  })

  it("ListenBrainz backlogs go out as one import with each listen's own time", () => {
    const body = buildListenBrainzBatchPayload([
      { track: track(1), startedAt: 100 },
      { track: track(2), startedAt: 200 }
    ]) as { listen_type: string; payload: { listened_at: number }[] }
    expect(body.listen_type).toBe('import')
    expect(body.payload.map((p) => p.listened_at)).toEqual([100, 200])
    expect((buildListenBrainzBatchPayload([{ track: track(1), startedAt: 100 }]) as { listen_type: string }).listen_type).toBe('single')
  })
})

describe('Last.fm Connect', () => {
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ytmd-scrobble-'))
    h.requests.length = 0
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('erases the password after a failed attempt too', async () => {
    h.answer = () => ok({ message: 'Invalid username or password' })
    const t = harness({ lastfmSession: '', lastfmUser: 'me', lastfmPassword: 'hunter2' })
    let action: ((id: string) => Promise<void>) | null = null
    ;(t.ctx.onAction as unknown as ReturnType<typeof vi.fn>).mockImplementation((fn: (id: string) => Promise<void>) => void (action = fn))
    const dispose = (await scrobblerPlugin.start(t.ctx)) as () => void
    await action!('lastfm-connect')
    expect(t.settings().lastfmPassword).toBe('')
    expect(t.settings().lastfmSession).toBe('')
    dispose()
  })
})
