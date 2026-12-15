import { randomUUID } from 'node:crypto'
import { createConnection } from 'node:net'
import type { Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { PlayerState } from '../../shared/types'
import { sanitizeImageUrl } from '../../main/security/validators'

/**
 * Minimal Discord Rich Presence client (local IPC named pipe), no dependencies.
 * Wire format: [opcode u32 LE][length u32 LE][JSON utf-8].
 * Everything fails silently when Discord isn't running.
 */

export const OP = { HANDSHAKE: 0, FRAME: 1, CLOSE: 2, PING: 3, PONG: 4 } as const
export const MAX_FRAME_BYTES = 64 * 1024

export function encodeFrame(op: number, payload: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(payload), 'utf8')
  const out = Buffer.alloc(8 + body.length)
  out.writeUInt32LE(op, 0)
  out.writeUInt32LE(body.length, 4)
  body.copy(out, 8)
  return out
}

export interface Frame {
  op: number
  data: unknown
}

/** Reassembles frames from an arbitrary chunking of the byte stream. */
export class FrameDecoder {
  private buf: Buffer = Buffer.alloc(0)

  /** Returns every complete frame; throws on a corrupt/oversized header (caller should drop the connection). */
  push(chunk: Buffer): Frame[] {
    this.buf = Buffer.concat([this.buf, chunk])
    const frames: Frame[] = []
    while (this.buf.length >= 8) {
      const op = this.buf.readUInt32LE(0)
      const len = this.buf.readUInt32LE(4)
      if (len > MAX_FRAME_BYTES || op > 4) throw new Error('Invalid Discord IPC frame')
      if (this.buf.length < 8 + len) break
      const json = this.buf.subarray(8, 8 + len).toString('utf8')
      this.buf = this.buf.subarray(8 + len)
      let data: unknown = null
      try {
        data = json ? JSON.parse(json) : null
      } catch {
        data = null
      }
      frames.push({ op, data })
    }
    return frames
  }
}

export function pipePath(index: number): string {
  if (process.platform === 'win32') return `\\\\?\\pipe\\discord-ipc-${index}`
  return join(process.env['XDG_RUNTIME_DIR'] || process.env['TMPDIR'] || tmpdir(), `discord-ipc-${index}`)
}

// ----------------------------------------------------------------- activity
export interface DiscordActivity {
  type: 2
  details: string
  state: string
  timestamps?: { start: number; end?: number }
  assets?: { large_image: string; large_text?: string }
  buttons?: { label: string; url: string }[]
  instance: false
}

export interface ActivityOptions {
  showArt: boolean
  showWhenPaused: boolean
  /** Adds a "Listen on YouTube Music" button (only when the track has a valid video id). */
  showButton?: boolean
}

/** Discord needs 2..128 chars for details/state. */
const field = (text: string, fallback: string): string => {
  const t = text.replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 128)
  return t.length >= 2 ? t : t.length === 1 ? `${t}​` : fallback
}

/** Pure: player state -> presence (null = clear it). */
export function buildActivity(s: PlayerState, opts: ActivityOptions, nowMs: number): DiscordActivity | null {
  if (!s.hasTrack || s.isAd || !s.title) return null
  if (!s.isPlaying && !opts.showWhenPaused) return null

  const activity: DiscordActivity = {
    type: 2,
    details: field(s.title, 'Unknown track'),
    state: field(s.isPlaying ? s.artist : `Paused · ${s.artist}`, 'Unknown artist'),
    instance: false
  }

  if (s.isPlaying && s.duration > 0) {
    const start = Math.floor(nowMs / 1000 - s.currentTime)
    activity.timestamps = { start, end: start + Math.round(s.duration) }
  }

  const art = opts.showArt ? sanitizeImageUrl(s.artworkUrl) : ''
  if (art && art.length <= 256) {
    activity.assets = { large_image: art, ...(s.album ? { large_text: field(s.album, 'Album') } : {}) }
  }
  if (opts.showButton && /^[\w-]{6,20}$/.test(s.videoId)) {
    activity.buttons = [{ label: 'Listen on YouTube Music', url: `https://music.youtube.com/watch?v=${s.videoId}` }]
  }
  return activity
}

// ------------------------------------------------------------------- client
export type RpcStatus = 'connecting' | 'connected' | 'waiting'

const MIN_UPDATE_INTERVAL = 4000
const RECONNECT_MS = 8000

export class DiscordRpc {
  private socket: Socket | null = null
  private decoder = new FrameDecoder()
  private ready = false
  private stopped = false
  private pipeIndex = 0
  private reconnectTimer: NodeJS.Timeout | null = null
  private flushTimer: NodeJS.Timeout | null = null
  private pending: DiscordActivity | null | undefined = undefined
  private lastSentJson: string | undefined
  private lastSentAt = 0
  private lastStatus: RpcStatus | undefined

  constructor(
    private readonly clientId: string,
    private readonly onStatus: (status: RpcStatus) => void
  ) {}

  start(): void {
    this.stopped = false
    this.lastStatus = undefined
    this.connect()
  }

  stop(): void {
    this.stopped = true
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    if (this.flushTimer) clearTimeout(this.flushTimer)
    this.reconnectTimer = this.flushTimer = null
    if (this.socket && this.ready) {
      try {
        this.socket.write(encodeFrame(OP.CLOSE, {}))
      } catch {
        /* ignore */
      }
    }
    this.socket?.destroy()
    this.socket = null
    this.ready = false
  }

  /** Latest wins; updates are rate-limited and de-duplicated. */
  setActivity(activity: DiscordActivity | null): void {
    this.pending = activity
    this.flush()
  }

  /** Reports only real changes; hopping across the 10 pipes stays "waiting" instead of flickering. */
  private report(status: RpcStatus): void {
    if (status === this.lastStatus) return
    this.lastStatus = status
    this.onStatus(status)
  }

  private connect(): void {
    if (this.stopped) return
    if (this.lastStatus !== 'waiting') this.report('connecting')
    const socket = createConnection(pipePath(this.pipeIndex))
    this.socket = socket
    this.decoder = new FrameDecoder()
    this.ready = false

    socket.on('connect', () => socket.write(encodeFrame(OP.HANDSHAKE, { v: 1, client_id: this.clientId })))
    socket.on('data', (chunk) => {
      let frames: Frame[]
      try {
        frames = this.decoder.push(chunk)
      } catch {
        socket.destroy()
        return
      }
      for (const f of frames) {
        if (f.op === OP.PING) socket.write(encodeFrame(OP.PONG, f.data))
        else if (f.op === OP.CLOSE) socket.destroy()
        else if (f.op === OP.FRAME && (f.data as { evt?: string } | null)?.evt === 'READY') {
          this.ready = true
          this.lastSentJson = undefined
          this.report('connected')
          this.flush()
        }
      }
    })
    const lost = (): void => {
      if (this.socket !== socket) return
      this.socket = null
      this.ready = false
      if (this.stopped) return
      // Try the next pipe first (Discord may be on discord-ipc-1..9), then wait and retry quietly.
      this.pipeIndex = (this.pipeIndex + 1) % 10
      this.report('waiting')
      if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
      this.reconnectTimer = setTimeout(() => this.connect(), this.pipeIndex === 0 ? RECONNECT_MS : 400)
    }
    socket.on('error', lost)
    socket.on('close', lost)
  }

  private flush(): void {
    if (!this.ready || !this.socket || this.pending === undefined) return
    const wait = this.lastSentAt + MIN_UPDATE_INTERVAL - Date.now()
    if (wait > 0) {
      if (!this.flushTimer) {
        this.flushTimer = setTimeout(() => {
          this.flushTimer = null
          this.flush()
        }, wait)
      }
      return
    }
    const activity = this.pending
    const json = JSON.stringify(activity)
    this.pending = undefined
    if (json === this.lastSentJson) return
    this.lastSentJson = json
    this.lastSentAt = Date.now()
    this.socket.write(
      encodeFrame(OP.FRAME, {
        cmd: 'SET_ACTIVITY',
        args: { pid: process.pid, activity },
        nonce: randomUUID()
      })
    )
  }
}
