import { listenThreshold } from '../../shared/listening'
import type { PlayRecord } from '../../shared/listening'
import type { PlayerState } from '../../shared/types'

type Snapshot = Pick<PlayerState, 'hasTrack' | 'isAd' | 'videoId' | 'title' | 'artist' | 'album' | 'artworkUrl' | 'duration' | 'currentTime' | 'isPlaying'>

/**
 * Turns the stream of player states into counted listens. It is purely event driven: `update` is called by the
 * player-state store when something changes (nothing here has a timer or reads the page).
 *
 * Listening time is the sum of small forward steps of `currentTime` while playing, so seeking neither adds nor removes
 * credit and a pause adds nothing. A listen is COUNTED once it reached `listenThreshold` (30 s, or half of a very short
 * track), but it is only WRITTEN when it ends (next track, loop, playback stopped, app quit), so `listenedSeconds` is the
 * real total instead of the 30 s mark.
 */
export class PlayCounter {
  private videoId = ''
  private lastTime = 0
  private played = 0
  private startedAt = 0
  private track: Omit<PlayRecord, 'playedAt' | 'listenedSeconds' | 'source'> | null = null
  private qualified = false

  constructor(
    private readonly sink: (play: PlayRecord) => void,
    private readonly now: () => number = Date.now
  ) {}

  update(s: Snapshot): void {
    if (!s.hasTrack || !s.videoId) {
      this.flush() // playback stopped / queue ended
      return
    }
    if (s.isAd || !s.title.trim()) return // ads sit between tracks; the next real track ends the previous play

    if (s.videoId !== this.videoId) {
      this.flush()
      this.begin(s)
    } else if (this.restarted(s)) {
      this.flush() // the same track started over (repeat one, or a replay)
      this.begin(s)
    }

    if (!s.isPlaying) {
      this.lastTime = s.currentTime
      return
    }
    if (this.startedAt === 0) this.startedAt = this.now()
    const step = s.currentTime - this.lastTime
    if (step > 0 && step <= 3) this.played += step
    this.lastTime = s.currentTime

    // Metadata can improve after the first update (title / album / duration arrive late): keep the freshest.
    this.track = {
      videoId: s.videoId,
      title: s.title,
      artist: s.artist,
      album: s.album,
      thumbnail: s.artworkUrl,
      duration: s.duration
    }
    if (!this.qualified && this.played >= listenThreshold(s.duration)) this.qualified = true
  }

  /** Ends the current listen: written if it qualified, dropped (a skip) if it did not. Safe to call at any time. */
  flush(): void {
    const play = this.pending()
    if (play) this.sink(play) // only a counted listen is written
    this.videoId = ''
    this.track = null
    this.qualified = false
    this.played = 0
    this.startedAt = 0
    this.lastTime = 0
  }

  /** The counted listen not yet written, or null. Read-only: the listen keeps running (export must not split it). */
  pending(): PlayRecord | null {
    const t = this.track
    if (!t || !this.qualified) return null // no track, or not listened long enough: nothing is waiting
    return { ...t, playedAt: this.startedAt || this.now(), listenedSeconds: Math.round(this.played), duration: Math.round(t.duration), source: 'live' }
  }

  /**
   * Back at the start after playing most of it. The marks (near 0 s, from past 20 s, a jump of over 15 s) scale down
   * for short tracks, which never get past 20 s: otherwise looping a 16 s interlude would stay one listen forever.
   */
  private restarted(s: Snapshot): boolean {
    const d = Number.isFinite(s.duration) && s.duration > 0 ? s.duration : Infinity
    return (
      this.qualified &&
      s.currentTime < Math.min(5, d * 0.25) &&
      this.lastTime > Math.min(20, d * 0.6) &&
      this.lastTime - s.currentTime > Math.min(15, d * 0.5)
    )
  }

  private begin(s: Snapshot): void {
    this.videoId = s.videoId
    this.lastTime = s.currentTime
    this.played = 0
    this.startedAt = 0
    this.qualified = false
    this.track = null
  }
}
