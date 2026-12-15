import type { BridgeCommand, PageSnapshot, PlayerState } from '../../../shared/types'
import { DEFAULT_VOLUME_STEP, clampVolume, volumeDown, volumeUp } from '../../../shared/volume'
import { PlayerStateStore } from '../player-store'
import type { MusicProviderAdapter, NowPlaying, PageBridge } from '../types'
import { ProviderUnavailableError } from '../types'

/**
 * YouTube Music implementation of MusicProviderAdapter.
 * Talks to the page through a PageBridge (Electron: WebContents.executeJavaScript;
 * tests: an in-memory fake), and mirrors every snapshot into the PlayerStateStore.
 */
export class YouTubeMusicProvider implements MusicProviderAdapter {
  readonly id = 'youtube-music' as const
  readonly displayName = 'YouTube Music'

  constructor(
    private readonly bridge: PageBridge,
    private readonly store: PlayerStateStore
  ) {}

  /** Called by the relay whenever the page pushes a snapshot (media events). */
  handleSnapshot(snapshot: PageSnapshot): void {
    this.store.update({
      ...snapshot,
      volume: clampVolume(snapshot.volume),
      activeProvider: this.id
    })
  }

  /** Position-only update pushed by the page between full snapshots (timeupdate). */
  handleProgress(currentTime: number): void {
    this.store.update({ currentTime })
  }

  getState(): PlayerState {
    return this.store.getState()
  }

  private async run(command: BridgeCommand): Promise<PageSnapshot> {
    const snapshot = await this.bridge.exec(command)
    if (!snapshot) throw new ProviderUnavailableError('YouTube Music is not ready yet')
    this.handleSnapshot(snapshot)
    return snapshot
  }

  async play(): Promise<void> {
    await this.run({ type: 'play' })
  }
  async pause(): Promise<void> {
    await this.run({ type: 'pause' })
  }
  async togglePlay(): Promise<void> {
    await this.run({ type: 'toggle' })
  }
  async next(): Promise<void> {
    await this.run({ type: 'next' })
  }
  async previous(): Promise<void> {
    await this.run({ type: 'previous' })
  }

  async getVolume(): Promise<number> {
    try {
      return clampVolume((await this.run({ type: 'snapshot' })).volume)
    } catch (err) {
      if (err instanceof ProviderUnavailableError) return this.store.getState().volume
      throw err
    }
  }

  async setVolume(volume: number): Promise<number> {
    const target = clampVolume(volume)
    const snap = await this.run({ type: 'setVolume', volume: target })
    return clampVolume(snap.volume)
  }

  async volumeUp(step: number = DEFAULT_VOLUME_STEP): Promise<number> {
    return this.setVolume(volumeUp(await this.getVolume(), step))
  }

  async volumeDown(step: number = DEFAULT_VOLUME_STEP): Promise<number> {
    return this.setVolume(volumeDown(await this.getVolume(), step))
  }

  async mute(): Promise<void> {
    await this.run({ type: 'mute' })
  }
  async unmute(): Promise<void> {
    await this.run({ type: 'unmute' })
  }
  async toggleMute(): Promise<void> {
    const snap = await this.run({ type: 'snapshot' })
    await this.run({ type: snap.isMuted ? 'unmute' : 'mute' })
  }

  async like(): Promise<void> {
    await this.run({ type: 'like' })
  }
  async dislike(): Promise<void> {
    await this.run({ type: 'dislike' })
  }

  async seek(seconds: number): Promise<void> {
    const time = Number.isFinite(seconds) ? Math.max(0, seconds) : 0
    await this.run({ type: 'seek', time })
  }

  async toggleShuffle(): Promise<void> {
    await this.run({ type: 'shuffle' })
  }
  async cycleRepeat(): Promise<void> {
    await this.run({ type: 'repeat' })
  }

  async getNowPlaying(): Promise<NowPlaying> {
    let s: PlayerState | PageSnapshot
    try {
      s = await this.run({ type: 'snapshot' })
    } catch (err) {
      if (!(err instanceof ProviderUnavailableError)) throw err
      s = this.store.getState()
    }
    return {
      provider: this.id,
      hasTrack: s.hasTrack,
      videoId: s.videoId,
      title: s.title,
      artist: s.artist,
      album: s.album,
      artworkUrl: s.artworkUrl,
      duration: s.duration,
      currentTime: s.currentTime,
      isPlaying: s.isPlaying,
      likeState: s.likeState
    }
  }
}
