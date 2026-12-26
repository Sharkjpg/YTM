/**
 * Sleep timer logic, free of Electron and real clocks so it can be tested deterministically:
 * the plugin calls `tick()` every ~250 ms; tests call it with a fake clock.
 *
 * Behaviour
 *  - "N minutes": counts down; during the last FADE seconds the volume ramps linearly to 0;
 *    at 0 it pauses and restores the original volume (so the next play isn't silent).
 *  - "End of current track": fades over the last FADE seconds of the song and pauses just before
 *    it ends (so autoplay never starts the next one). If the track changes unexpectedly it pauses
 *    right away.
 */

export const FADE_SECONDS = 10
export const END_OF_TRACK_PAUSE_AT = 0.35

export type SleepMode = { kind: 'minutes'; minutes: number } | { kind: 'end-of-track' } | { kind: 'tracks'; count: number }

export interface TimerPlayerState {
  videoId: string
  duration: number
  currentTime: number
  volume: number
  isAd?: boolean
}

export interface SleepTimerDeps {
  now(): number
  getState(): TimerPlayerState
  setVolume(volume: number): void | Promise<unknown>
  pause(): void | Promise<unknown>
  /** Runs once, after playback has been paused and the volume restored (e.g. minimize or quit the app). */
  onFinish?(): void
}

export interface SleepStatus {
  active: boolean
  mode: SleepMode | null
  /** Seconds until playback stops (null when unknown, e.g. duration not loaded yet). */
  remainingSeconds: number | null
  fading: boolean
}

const IDLE: SleepStatus = { active: false, mode: null, remainingSeconds: null, fading: false }

export function parseMinutes(minutes: unknown): number | null {
  const n = typeof minutes === 'number' ? minutes : Number(minutes)
  return Number.isFinite(n) && n >= 1 && n <= 24 * 60 ? Math.round(n) : null
}

export class SleepTimer {
  private mode: SleepMode | null = null
  private endAt = 0
  private startTrack = ''
  private settleUntil = 0 // until then, a late position after a song change may still be the previous song's
  private baseVolume: number | null = null
  private lastSent = -1
  private listeners = new Set<(s: SleepStatus) => void>()
  private last: SleepStatus = IDLE

  constructor(
    private readonly deps: SleepTimerDeps,
    private readonly fadeSeconds: number = FADE_SECONDS
  ) {}

  onChange(cb: (s: SleepStatus) => void): () => void {
    this.listeners.add(cb)
    return () => this.listeners.delete(cb)
  }

  status(): SleepStatus {
    return this.last
  }

  private publish(s: SleepStatus): void {
    const prev = this.last
    this.last = s
    const changed =
      prev.mode !== s.mode || // the mode object is replaced whenever the song count drops
      prev.active !== s.active ||
      prev.fading !== s.fading ||
      (prev.remainingSeconds === null ? null : Math.ceil(prev.remainingSeconds)) !==
        (s.remainingSeconds === null ? null : Math.ceil(s.remainingSeconds))
    if (changed) for (const cb of this.listeners) cb(s)
  }

  start(mode: SleepMode): boolean {
    // Reject a song count that could never run down, before any state changes.
    if (mode.kind === 'tracks' && !(Number.isInteger(mode.count) && mode.count >= 1)) return false
    if (mode.kind === 'minutes') {
      const minutes = parseMinutes(mode.minutes)
      if (minutes === null) return false
      this.mode = { kind: 'minutes', minutes }
      this.endAt = this.deps.now() + minutes * 60_000
    } else {
      this.mode = { ...mode } // end-of-track, or a song count that includes the current song
    }
    // Remember which song is playing, so tick() can tell when it changes; an empty id lets tick() adopt the next real song.
    const now = this.deps.getState()
    this.startTrack = mode.kind === 'tracks' && now.isAd ? '' : now.videoId // a count must not start on an ad
    this.restoreVolumeIfFading() // restarting mid-fade must not remember a faded volume
    this.baseVolume = null
    this.lastSent = -1
    this.settleUntil = 0
    this.tick()
    return true
  }

  /** Cancels the timer. If it was mid-fade the original volume comes back. */
  cancel(): void {
    this.restoreVolumeIfFading()
    this.reset()
  }

  private reset(): void {
    this.mode = null
    this.baseVolume = null
    this.lastSent = -1
    this.publish(IDLE)
  }

  private restoreVolumeIfFading(): void {
    if (this.baseVolume !== null) void this.deps.setVolume(this.baseVolume)
  }

  private remaining(): number | null {
    if (!this.mode) return null
    // Earlier counted songs have no known stop time, so they never fade or pause.
    if (this.mode.kind === 'tracks' && this.mode.count > 1) return null
    if (this.mode.kind === 'minutes') return Math.max(0, (this.endAt - this.deps.now()) / 1000)
    const s = this.deps.getState()
    return s.duration > 0 ? Math.max(0, s.duration - s.currentTime) : null
  }

  private finish(): void {
    // Land exactly on silence (ticks are discrete), then pause, then bring the level back.
    if (this.baseVolume !== null) void this.deps.setVolume(0)
    void this.deps.pause()
    this.restoreVolumeIfFading()
    this.reset()
    try {
      this.deps.onFinish?.()
    } catch {
      /* the follow-up action must never break the timer */
    }
  }

  /** Advance the timer. Safe to call at any rate. */
  tick(): void {
    if (!this.mode) return

    // end-of-track and song counts: react when the song changes under us (skip / autoplay).
    if (this.mode.kind !== 'minutes') {
      const { videoId: id, isAd, currentTime, duration } = this.deps.getState()
      // An ad has its own id and clock but is not a song, even during the last counted one: hold the count,
      // undo any fade and wait for music, so the ad neither ends the timer nor drives the final fade.
      if (this.mode.kind === 'tracks' && isAd) {
        this.restoreVolumeIfFading()
        return this.publish({ active: true, mode: this.mode, remainingSeconds: null, fading: false })
      }
      // A different non-empty id than the adopted song means it changed: count it down, or stop if none are left.
      if (this.startTrack && id && id !== this.startTrack) {
        // A manual skip counts as a finished song, exactly like a natural track change.
        if (this.mode.kind !== 'tracks' || this.mode.count <= 1) return this.finish()
        this.mode = { kind: 'tracks', count: this.mode.count - 1 }
        this.startTrack = id
        this.settleUntil = this.deps.now() + 2000
      }
      // No song adopted yet (nothing loaded, or a count begun on an ad): take the first id seen (a count never gets here on an ad).
      if (!this.startTrack && id) this.startTrack = id
      // The new id can arrive with the previous song's time: briefly distrust late positions. The deadline lets a real seek through.
      if (this.deps.now() < this.settleUntil && currentTime > duration / 2) {
        return this.publish({ active: true, mode: this.mode, remainingSeconds: null, fading: false })
      }
    }

    const remaining = this.remaining()
    const fading = remaining !== null && remaining <= this.fadeSeconds
    this.publish({ active: true, mode: this.mode, remainingSeconds: remaining, fading })
    if (remaining === null) return

    const done = this.mode.kind === 'minutes' ? remaining <= 0 : remaining <= END_OF_TRACK_PAUSE_AT
    if (done) return this.finish()

    if (fading) {
      if (this.baseVolume === null) this.baseVolume = this.deps.getState().volume
      const target = Math.max(0, Math.round(this.baseVolume * (remaining / this.fadeSeconds)))
      if (target !== this.lastSent) {
        this.lastSent = target
        void this.deps.setVolume(target)
      }
    }
  }
}
