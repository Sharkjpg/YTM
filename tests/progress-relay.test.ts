import { describe, expect, it, vi } from 'vitest'

const handlers = new Map<string, (event: unknown, payload: unknown) => void>()
vi.mock('electron', () => ({
  ipcMain: {
    on: (channel: string, h: (event: unknown, payload: unknown) => void) => void handlers.set(channel, h),
    removeListener: (channel: string) => void handlers.delete(channel)
  }
}))

import { attachStateRelay } from '../src/main/providers/youtube-music/bridge'
import { YouTubeMusicProvider } from '../src/main/providers/youtube-music/adapter'
import { PlayerStateStore } from '../src/main/providers/player-store'
import { sanitizeProgress } from '../src/main/security/validators'
import { IPC } from '../src/shared/constants'

describe('position-only progress messages', () => {
  it('accept exactly { t: finite number }, clamped; anything else is not a progress message', () => {
    expect(sanitizeProgress({ t: 12.3 })).toBe(12.3)
    expect(sanitizeProgress({ t: -5 })).toBe(0)
    expect(sanitizeProgress({ t: 1e9 })).toBe(86400)
    for (const bad of [{ t: '1' }, { t: Number.NaN }, { t: 1, title: 'x' }, { currentTime: 1 }, [1], null, 't', 1]) expect(sanitizeProgress(bad)).toBeNull()
  })

  it('the relay sends progress to the store (currentTime only) and full snapshots as before, from the music page only', () => {
    const mainFrame = { url: 'https://music.youtube.com/watch?v=x' }
    const wc = { mainFrame }
    const store = new PlayerStateStore()
    const ytm = new YouTubeMusicProvider({ exec: async () => null }, store)
    const changes: string[][] = []
    store.onChange(({ changed }) => changes.push(changed))
    const stop = attachStateRelay(
      () => wc as never,
      (s) => ytm.handleSnapshot(s),
      (t) => ytm.handleProgress(t)
    )
    const send = (json: string, sender: unknown = wc, frame: unknown = mainFrame): void => handlers.get(IPC.ytmState)!({ sender, senderFrame: frame }, json)

    send(JSON.stringify({ hasTrack: true, title: 'Song', currentTime: 1, duration: 200, isPlaying: true, volume: 50 }))
    expect(store.getState()).toMatchObject({ title: 'Song', currentTime: 1, isPlaying: true })
    changes.length = 0
    send(JSON.stringify({ t: 2.5 }))
    expect(store.getState()).toMatchObject({ title: 'Song', currentTime: 2.5, isPlaying: true })
    expect(changes).toEqual([['currentTime']])
    send(JSON.stringify({ t: 99 }), { other: true }) // another sender
    send(JSON.stringify({ t: 99 }), wc, { url: 'https://evil.example/' }) // a sub-frame
    expect(store.getState().currentTime).toBe(2.5)
    stop()
  })
})
