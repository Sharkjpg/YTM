import { timingSafeEqual } from 'node:crypto'
import type { IncomingHttpHeaders, IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import type { WebSocket, WebSocketServer } from 'ws'
import { API_HOST, API_PREFIX } from '../../shared/constants'
import { parseStep } from '../../shared/volume'
import { PROGRESS_KEYS } from '../../main/providers/player-store'
import type { PlayerStateStore } from '../../main/providers/player-store'
import { ProviderUnavailableError } from '../../main/providers/types'
import type { MusicProviderAdapter } from '../../main/providers/types'
import { HttpError, MiniApp } from './mini-http'
import type { Reply, Req } from './mini-http'
import type { PairingManager } from './pairing'

export interface ApiServerOptions {
  /** Resolved per request so a provider switch (Phase 2) needs no restart. */
  provider: () => MusicProviderAdapter
  store: PlayerStateStore
  port: number
  host?: string
  /** When set, every request / WS connection needs `Authorization: Bearer <token>` (or ?token=). */
  token?: string | null
  version?: string
  /** Opens/closes the lyrics view (provided by the app; absent when the lyrics plugin is off). */
  onToggleLyrics?: () => boolean
  /** One-click pairing (public routes under /pair). Absent = no pairing endpoints. */
  pairing?: PairingManager
  /** Library playlists and "play this playlist" (the page is untrusted: ids are validated by the provider of this hook). */
  playlists?: { list(): Promise<{ id: string; title: string }[]>; play(id: string): Promise<boolean> }
  /** Runs a whitelisted app command (equalizer preset, sleep timer, mini player...). Returns false when unknown. */
  runCommand?: (id: string) => Promise<boolean>
  /** Small read-only status of the app features keys can toggle (equalizer, sleep timer, mini player). */
  extras?: () => Record<string, unknown>
}

type Access = { ok: true } | { ok: false; status: number; message: string }

const ALLOWED_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]'])

function hostnameOf(hostHeader: string | undefined): string {
  if (!hostHeader) return ''
  // Strip the port, keep IPv6 brackets intact.
  return hostHeader.replace(/:\d+$/, '').toLowerCase()
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a)
  const bb = Buffer.from(b)
  return ab.length === bb.length && timingSafeEqual(ab, bb)
}

function extractToken(headers: IncomingHttpHeaders, url: string): string | null {
  const auth = headers.authorization
  if (typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ')) return auth.slice(7).trim()
  try {
    return new URL(url, 'http://localhost').searchParams.get('token')
  } catch {
    return null
  }
}

/**
 * Local-only hardening, applied to REST and the WebSocket upgrade alike:
 *  - Host header must be loopback (blocks DNS-rebinding),
 *  - any browser `Origin` is rejected (blocks drive-by requests from web pages; the
 *    Stream Deck plugin / curl / scripts don't send one),
 *  - optional bearer token (constant-time compare).
 */
export function checkAccess(headers: IncomingHttpHeaders, url: string, token: string | null | undefined, needsToken = true): Access {
  if (!ALLOWED_HOSTNAMES.has(hostnameOf(headers.host))) {
    return { ok: false, status: 403, message: 'Forbidden host' }
  }
  if (headers.origin !== undefined) {
    return { ok: false, status: 403, message: 'Browser origins are not allowed' }
  }
  if (token && needsToken) {
    const given = extractToken(headers, url)
    if (!given || !safeEqual(given, token)) {
      return { ok: false, status: 401, message: 'Missing or invalid bearer token' }
    }
  }
  return { ok: true }
}

/** Commands a paired client may run through POST /command. Anything else is refused. */
export const ALLOWED_COMMANDS =
  /^(eq:preset:[a-z0-9-]{1,30}|eq:toggle:[a-z0-9-]{1,30}|sleep:start:(5|10|15|30|45|60|90|120|track)|sleep:cancel|sleep:toggle:(5|10|15|30|45|60|90|120|track)|app:mini-player|playback:(shuffle|repeat))$/

/** Only the pairing handshake is reachable without the token (it needs the user's approval instead). */
export function isPublicRoute(url: string): boolean {
  const path = url.split('?')[0]
  return path === `${API_PREFIX}/pair/request` || path === `${API_PREFIX}/pair/status` || path === `${API_PREFIX}/pair/ready`
}

function parseVolume(body: unknown): number {
  const raw = (body as { volume?: unknown } | null | undefined)?.volume
  const n = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : raw
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0 || n > 100) {
    throw new HttpError(400, '"volume" must be a number between 0 and 100')
  }
  return Math.round(n)
}

function parseStepBody(body: unknown): number {
  const step = parseStep((body as { step?: unknown } | null | undefined)?.step)
  if (step === null) throw new HttpError(400, '"step" must be a number between 1 and 100')
  return step
}

export class ApiServer {
  readonly app: MiniApp
  private wss: WebSocketServer | null = null
  /** WebSocket.OPEN (1), captured when `ws` is loaded. */
  private wsOpen = 1
  private unsubscribe: (() => void) | null = null
  private heartbeat: NodeJS.Timeout | null = null
  private progressTimer: NodeJS.Timeout | null = null
  private boundPort = 0
  onClientsChanged?: (count: number) => void

  constructor(private readonly options: ApiServerOptions) {
    this.app = this.buildApp()
  }

  get port(): number {
    return this.boundPort
  }

  get clientCount(): number {
    return this.wss ? this.wss.clients.size : 0
  }

  private buildApp(): MiniApp {
    const app = new MiniApp()

    app.addHook('onRequest', async (req, reply) => {
      const access = checkAccess(req.headers, req.url, this.options.token, !(this.options.pairing && isPublicRoute(req.url)))
      if (!access.ok) return reply.code(access.status).send({ error: access.message })
    })

    app.setErrorHandler((err: Error & { statusCode?: number }, _req, reply) => {
      if (err instanceof ProviderUnavailableError) return reply.code(503).send({ error: err.message })
      const status = err.statusCode && err.statusCode >= 400 ? err.statusCode : 500
      return reply.code(status).send({ error: status === 500 ? 'Internal error' : err.message })
    })

    const provider = (): MusicProviderAdapter => this.options.provider()
    const respond = (reply: Reply) => reply.send({ ok: true, state: provider().getState() })

    const simple: Record<string, (p: MusicProviderAdapter) => Promise<unknown>> = {
      '/play': (p) => p.play(),
      '/pause': (p) => p.pause(),
      '/toggle-play': (p) => p.togglePlay(),
      '/next': (p) => p.next(),
      '/previous': (p) => p.previous(),
      '/mute': (p) => p.mute(),
      '/unmute': (p) => p.unmute(),
      '/toggle-mute': (p) => p.toggleMute(),
      '/like': (p) => p.like(),
      '/dislike': (p) => p.dislike(),
      '/shuffle': (p) => p.toggleShuffle(),
      '/repeat': (p) => p.cycleRepeat()
    }

    app.register(
      async (scope) => {
        scope.get('/', async () => ({
          name: 'ytm-desktop',
          version: this.options.version ?? 'dev',
          provider: provider().id,
          clients: this.clientCount
        }))

        scope.get('/state', async () => provider().getState())

        for (const [path, handler] of Object.entries(simple)) {
          scope.post(path, async (_req: Req, reply: Reply) => {
            await handler(provider())
            return respond(reply)
          })
        }

        scope.post('/lyrics/toggle', async (_req, reply) => {
          if (!this.options.onToggleLyrics || !this.options.onToggleLyrics()) {
            throw new HttpError(404, 'The Live Lyrics plugin is turned off')
          }
          return respond(reply)
        })

        // ---- pairing (the only unauthenticated routes: host/origin are still enforced, and the user must approve)
        const pairing = this.options.pairing
        if (pairing) {
          scope.get('/pair/ready', async () => ({ armed: pairing.isArmed(), tokenRequired: !!this.options.token }))
          scope.post('/pair/request', async (req, reply) => {
            const client = (req.body as { client?: unknown } | null | undefined)?.client
            const result = pairing.request(client)
            if (!result.ok) return reply.code(result.status).send({ error: result.message })
            return result.tokenRequired
              ? { tokenRequired: true, id: result.id, pollKey: result.pollKey, code: result.code, expiresIn: result.expiresIn, autoApproved: result.autoApproved }
              : { tokenRequired: false }
          })
          scope.get('/pair/status', async (req, reply) => {
            const q = req.query as { id?: unknown }
            const key = req.headers['x-pair-key']
            const result = pairing.status(q.id, typeof key === 'string' ? key : '')
            if (!result) return reply.code(404).send({ error: 'Unknown or expired pairing request' })
            return result
          })
        }

        scope.post('/seek', async (req, reply) => {
          const raw = (req.body as { time?: unknown } | null | undefined)?.time
          if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0 || raw > 86_400) throw new HttpError(400, '"time" must be seconds between 0 and 86400')
          await provider().seek(raw)
          return respond(reply)
        })

        scope.get('/playlists', async () => {
          if (!this.options.playlists) throw new HttpError(404, 'Playlists are not available')
          return { playlists: await this.options.playlists.list() }
        })
        scope.post('/playlists/play', async (req, reply) => {
          const id = (req.body as { id?: unknown } | null | undefined)?.id
          if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{2,60}$/.test(id)) throw new HttpError(400, '"id" must be a playlist id')
          if (!this.options.playlists || !(await this.options.playlists.play(id))) throw new HttpError(404, 'Could not start that playlist')
          return respond(reply)
        })

        scope.post('/command', async (req, reply) => {
          const id = (req.body as { id?: unknown } | null | undefined)?.id
          if (typeof id !== 'string' || !ALLOWED_COMMANDS.test(id)) throw new HttpError(400, 'Unknown command')
          if (!this.options.runCommand || !(await this.options.runCommand(id))) throw new HttpError(404, 'That command is not available')
          return reply.send({ ok: true, extras: this.options.extras?.() ?? {} })
        })
        scope.get('/extras', async () => this.options.extras?.() ?? {})

        scope.post('/volume', async (req, reply) => {
          await provider().setVolume(parseVolume(req.body))
          return respond(reply)
        })
        scope.post('/volume/up', async (req, reply) => {
          await provider().volumeUp(parseStepBody(req.body))
          return respond(reply)
        })
        scope.post('/volume/down', async (req, reply) => {
          await provider().volumeDown(parseStepBody(req.body))
          return respond(reply)
        })
      },
      { prefix: API_PREFIX }
    )

    return app
  }

  /** Starts listening on 127.0.0.1 (never any other interface). Resolves with the bound port. */
  async start(): Promise<number> {
    const host = this.options.host ?? API_HOST
    if (host !== '127.0.0.1' && host !== '::1' && host !== 'localhost') {
      throw new Error('The control API may only bind to loopback')
    }
    await this.app.listen({ host, port: this.options.port })
    const address = this.app.server.address()
    this.boundPort = typeof address === 'object' && address ? address.port : this.options.port
    // A late socket/server error (e.g. a client reset) must never become an uncaught exception in the main process.
    this.app.server.on('error', () => undefined)

    // `ws` (~17 ms to load) is only needed once the server is listening, so it is loaded here and not at app startup.
    const ws = await import('ws')
    this.wsOpen = ws.WebSocket.OPEN
    const wss = new ws.WebSocketServer({ noServer: true, maxPayload: 16 * 1024 })
    this.wss = wss

    this.app.server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      socket.on('error', () => undefined)
      const url = req.url ?? ''
      const pathname = url.split('?')[0]
      if (pathname !== '/ws') {
        socket.destroy()
        return
      }
      const access = checkAccess(req.headers, url, this.options.token)
      if (!access.ok) {
        socket.write(`HTTP/1.1 ${access.status} ${access.status === 401 ? 'Unauthorized' : 'Forbidden'}\r\nConnection: close\r\n\r\n`)
        socket.destroy()
        return
      }
      wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req))
    })

    wss.on('connection', (ws: WebSocket & { isAlive?: boolean }) => {
      ws.isAlive = true
      // Oversized / invalid frames surface as 'error' on the socket: without a listener that throws in the main process.
      ws.on('error', () => ws.terminate())
      ws.on('pong', () => {
        ws.isAlive = true
      })
      ws.on('message', (data) => {
        try {
          const msg = JSON.parse(data.toString()) as { type?: string }
          if (msg.type === 'ping') ws.send(JSON.stringify({ type: 'pong' }))
          else if (msg.type === 'get-state') this.send(ws, 'state', this.options.provider().getState())
        } catch {
          /* ignore malformed client messages */
        }
      })
      ws.on('close', () => this.onClientsChanged?.(this.clientCount))
      this.send(ws, 'state', this.options.provider().getState())
      this.onClientsChanged?.(this.clientCount)
    })

    this.unsubscribe = this.options.store.onChange(({ state, changed }) => {
      if (changed.every((k) => PROGRESS_KEYS.has(k))) {
        this.scheduleProgress()
      } else {
        this.broadcast('state', state)
      }
    })

    this.heartbeat = setInterval(() => {
      for (const client of wss.clients as Set<WebSocket & { isAlive?: boolean }>) {
        if (client.isAlive === false) {
          client.terminate()
          continue
        }
        client.isAlive = false
        client.ping()
      }
    }, 15000)

    return this.boundPort
  }

  private scheduleProgress(): void {
    if (this.progressTimer) return
    this.progressTimer = setTimeout(() => {
      this.progressTimer = null
      const latest = this.options.store.getState()
      this.broadcast('progress', { currentTime: latest.currentTime, duration: latest.duration })
    }, 1000)
  }

  private send(ws: WebSocket, type: string, data: unknown): void {
    if (ws.readyState === this.wsOpen) ws.send(JSON.stringify({ type, data }))
  }

  broadcast(type: string, data: unknown): void {
    if (!this.wss) return
    const payload = JSON.stringify({ type, data })
    for (const client of this.wss.clients) {
      if (client.readyState === this.wsOpen) client.send(payload)
    }
  }

  async stop(): Promise<void> {
    this.unsubscribe?.()
    this.unsubscribe = null
    if (this.heartbeat) clearInterval(this.heartbeat)
    if (this.progressTimer) clearTimeout(this.progressTimer)
    this.heartbeat = this.progressTimer = null
    if (this.wss) {
      for (const client of this.wss.clients) client.terminate()
      this.wss.close()
      this.wss = null
    }
    await this.app.close()
    this.boundPort = 0
  }
}
