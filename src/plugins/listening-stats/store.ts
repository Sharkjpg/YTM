import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readSync, statSync, unlinkSync } from 'node:fs'
import { appendFile, readFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { cleanThumbnail, mergePlays, parseHistoryLines, serializePlay } from '../../shared/listening'
import type { PlayRecord } from '../../shared/listening'

/** Above this the history file is not read into memory in one go (a runaway or foreign file); ~1.5 million listens. */
const MAX_HISTORY_BYTES = 400 * 1024 * 1024
/** The parsed history is kept this long after the last read: switching Recap ranges re-uses it, an idle app holds nothing. */
const CACHE_TTL_MS = 2 * 60_000

/**
 * The listening history: one JSON object per line in userData/listening-history.jsonl.
 *
 * Why a plain append-only file: a counted listen is one small append, nothing is held in memory between events, and a
 * crash can at worst damage the last line (which the reader skips). The file is only read when the Recap is opened or a
 * history import runs, so idle cost is zero. (No native SQLite module: it would have to be rebuilt for Electron.)
 * The parsed plays are cached briefly (keyed by the file's size and mtime, updated in place by append / import), so each
 * Recap range switch does not re-read and re-parse the whole file.
 */
export class PlayStore {
  private cache: { size: number; mtimeMs: number; plays: PlayRecord[] } | null = null
  private cacheTimer: NodeJS.Timeout | null = null

  constructor(readonly file: string) {}

  private stat(): { size: number; mtimeMs: number } | null {
    try {
      const st = statSync(this.file)
      return { size: st.size, mtimeMs: st.mtimeMs }
    } catch {
      return null
    }
  }

  private cacheValid(st: { size: number; mtimeMs: number } | null): boolean {
    return !!this.cache && !!st && this.cache.size === st.size && this.cache.mtimeMs === st.mtimeMs
  }

  private keep(plays: PlayRecord[]): void {
    const st = this.stat()
    this.cache = st ? { ...st, plays } : null
    if (this.cacheTimer) clearTimeout(this.cacheTimer)
    this.cacheTimer = this.cache ? setTimeout(() => this.dropCache(), CACHE_TTL_MS) : null
    this.cacheTimer?.unref?.()
  }

  /** Forgets the parsed plays (they are re-read from the file next time). */
  dropCache(): void {
    if (this.cacheTimer) clearTimeout(this.cacheTimer)
    this.cacheTimer = null
    this.cache = null
  }

  /** After a write: extend a cache that described the file just before it, otherwise drop it. */
  private written(before: { size: number; mtimeMs: number } | null, text: string): void {
    if (!this.cache) return
    if (!this.cacheValid(before)) return this.dropCache()
    const plays = this.cache.plays
    for (const r of parseHistoryLines(text)) plays.push(r)
    const st = this.stat()
    if (st) this.cache = { ...st, plays }
    else this.dropCache()
  }

  /** After a crash the last line can be cut short; a new record must start on a fresh line or it would be lost with it. */
  private lineBreakIfNeeded(): string {
    const size = this.size()
    if (size === 0) return ''
    const fd = openSync(this.file, 'r')
    try {
      const last = Buffer.alloc(1)
      readSync(fd, last, 0, 1, size - 1)
      return last[0] === 0x0a ? '' : '\n'
    } finally {
      closeSync(fd)
    }
  }

  /** Appends one live listen. Synchronous on purpose: a listen is written at most every few minutes, and this keeps it safe at quit. */
  append(play: PlayRecord): void {
    mkdirSync(dirname(this.file), { recursive: true })
    const before = this.cache ? this.stat() : null
    const text = this.lineBreakIfNeeded() + serializePlay({ ...play, thumbnail: cleanThumbnail(play.thumbnail) })
    appendFileSync(this.file, text, 'utf8')
    this.written(before, text)
  }

  size(): number {
    try {
      return statSync(this.file).size
    } catch {
      return 0
    }
  }

  /** All plays. The array may be the cached one: treat it as read-only. */
  async readAll(): Promise<PlayRecord[]> {
    if (!existsSync(this.file)) {
      this.dropCache()
      return []
    }
    const st = this.stat()
    if (this.cacheValid(st)) {
      this.keep(this.cache!.plays) // re-arms the expiry
      return this.cache!.plays
    }
    if ((st?.size ?? 0) > MAX_HISTORY_BYTES) throw new Error('The listening history file is unexpectedly large; not loading it.')
    const plays = parseHistoryLines(await readFile(this.file, 'utf8'))
    // Only cache what matches the file as it is now (a write may have landed while it was being read).
    const now = this.stat()
    if (st && now && now.size === st.size && now.mtimeMs === st.mtimeMs) this.keep(plays)
    else this.dropCache()
    return plays
  }

  /** Merges imported plays with what is stored (see mergePlays) and appends only the new ones. Re-running adds nothing. */
  async importPlays(incoming: PlayRecord[]): Promise<{ added: number; duplicates: number }> {
    const { added, duplicates } = mergePlays(await this.readAll(), incoming)
    if (added.length > 0) {
      mkdirSync(dirname(this.file), { recursive: true })
      const before = this.cache ? this.stat() : null
      const text = this.lineBreakIfNeeded() + added.map(serializePlay).join('')
      await appendFile(this.file, text, 'utf8')
      this.written(before, text)
    }
    return { added: added.length, duplicates }
  }

  clear(): void {
    this.dropCache()
    try {
      unlinkSync(this.file)
    } catch {
      /* nothing to delete */
    }
  }
}
