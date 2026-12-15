import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { ScrobbleTrack } from './tracker'

export type ScrobbleService = 'lastfm' | 'listenbrainz'

export interface QueuedScrobble {
  service: ScrobbleService
  track: ScrobbleTrack
  /** Unix seconds. */
  startedAt: number
}

/** Oldest entries go first once the queue is full: it can never grow without bound. */
export const QUEUE_CAP = 500
/** Last.fm takes at most 50 scrobbles per request; ListenBrainz imports use the same batch size. */
export const QUEUE_BATCH = 50

const str = (v: unknown, max = 500): string | null => (typeof v === 'string' && v.length <= max ? v : null)

function sanitize(raw: unknown): QueuedScrobble | null {
  const r = raw as { service?: unknown; track?: Record<string, unknown>; startedAt?: unknown } | null
  if (!r || (r.service !== 'lastfm' && r.service !== 'listenbrainz') || !r.track || typeof r.track !== 'object') return null
  const t = r.track
  const videoId = str(t.videoId, 64)
  const title = str(t.title)
  const artist = str(t.artist)
  const album = str(t.album)
  const duration = typeof t.duration === 'number' && Number.isFinite(t.duration) && t.duration >= 0 ? t.duration : 0
  const startedAt = typeof r.startedAt === 'number' && Number.isInteger(r.startedAt) && r.startedAt > 0 ? r.startedAt : 0
  if (videoId === null || !title || artist === null || album === null || !startedAt) return null
  return { service: r.service, track: { videoId, title, artist, album, duration }, startedAt }
}

/**
 * Scrobbles that could not be delivered (offline, service down), kept in a small JSON file so they survive a restart
 * and are sent once the service answers again. Bounded (QUEUE_CAP) and written only when it changes.
 */
export class ScrobbleQueue {
  private items: QueuedScrobble[] = []

  constructor(private readonly file: string) {
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown
      if (Array.isArray(parsed)) this.items = parsed.map(sanitize).filter((x): x is QueuedScrobble => x !== null).slice(-QUEUE_CAP)
    } catch {
      /* no queue yet, or an unreadable one: start empty */
    }
  }

  get size(): number {
    return this.items.length
  }

  count(service: ScrobbleService): number {
    return this.items.filter((i) => i.service === service).length
  }

  add(item: QueuedScrobble): void {
    this.items.push(item)
    if (this.items.length > QUEUE_CAP) this.items.splice(0, this.items.length - QUEUE_CAP)
    this.save()
  }

  /** The oldest queued scrobbles of one service (at most `max`), still in the queue until remove(). */
  take(service: ScrobbleService, max = QUEUE_BATCH): QueuedScrobble[] {
    const out: QueuedScrobble[] = []
    for (const i of this.items) {
      if (i.service !== service) continue
      out.push(i)
      if (out.length >= max) break
    }
    return out
  }

  remove(batch: readonly QueuedScrobble[]): void {
    if (batch.length === 0) return
    const gone = new Set(batch)
    this.items = this.items.filter((i) => !gone.has(i))
    this.save()
  }

  private save(): void {
    try {
      if (this.items.length === 0) {
        unlinkSync(this.file)
        return
      }
      mkdirSync(dirname(this.file), { recursive: true })
      const tmp = `${this.file}.tmp`
      writeFileSync(tmp, JSON.stringify(this.items), 'utf8')
      renameSync(tmp, this.file)
    } catch {
      /* nothing to delete, or the disk refused: the in-memory queue still retries this session */
    }
  }
}
