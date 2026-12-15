// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import type { Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LyricsPayload, PlayerState } from '../src/shared/types'

/** The side-panel lyrics view (renderer): its highlight follows line starts with one timeout per line, no frame loop. */

let player: Partial<PlayerState> = {}
vi.mock('../src/renderer/hooks/useYtmd', () => ({
  usePlayerState: () => player,
  usePlugins: () => ({ plugins: [], refresh: () => undefined })
}))

import { LyricsView } from '../src/renderer/components/LyricsView'

const LYRICS: LyricsPayload = {
  status: 'synced',
  source: 'lrclib',
  key: 'k',
  title: 'Song',
  artist: 'Artist',
  lines: [
    { time: 1, text: 'one' },
    { time: 5, text: 'two' },
    { time: 9, text: 'three' }
  ]
}

let root: Root
let host: HTMLElement
let rafs = 0
const lines = (): HTMLButtonElement[] => Array.from(host.querySelectorAll<HTMLButtonElement>('button[title="Jump to this line"]'))
const active = (): number => lines().findIndex((b) => b.className.includes('drop-shadow'))
const advance = async (ms: number): Promise<void> => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}

beforeEach(async () => {
  ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] })
  rafs = 0
  window.requestAnimationFrame = ((cb: FrameRequestCallback) => (rafs++, window.setTimeout(() => cb(performance.now()), 16))) as typeof window.requestAnimationFrame
  window.cancelAnimationFrame = ((id: number) => window.clearTimeout(id)) as typeof window.cancelAnimationFrame
  Element.prototype.scrollIntoView = vi.fn()
  Element.prototype.scrollTo = vi.fn() as unknown as Element['scrollTo']
  ;(window as unknown as Record<string, unknown>)['ytmd'] = {
    lyrics: { getCurrent: async () => LYRICS, onUpdate: () => () => undefined, close: vi.fn() },
    plugins: { setSettings: vi.fn() },
    player: { command: vi.fn(async () => undefined) }
  }
  player = { currentTime: 2, isPlaying: true, updatedAt: 1 }
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  await act(async () => {
    root.render(createElement(LyricsView))
  })
  await advance(0)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.useRealTimers()
})

describe('LyricsView highlight timing', () => {
  it('moves to the next line at its start (with the 0.2 s lead) and draws no frames in between', async () => {
    expect(active()).toBe(0)
    await advance(2700) // 4.7 s + 0.2 s lead: still line one
    expect(active()).toBe(0)
    await advance(150) // 4.85 s + 0.2 s: line two
    expect(active()).toBe(1)
    expect(rafs).toBe(0)
  })

  it('a state push for a seek reschedules the next change from the new position', async () => {
    player = { currentTime: 7, isPlaying: true, updatedAt: 2 }
    await act(async () => {
      root.render(createElement(LyricsView))
    })
    expect(active()).toBe(1)
    await advance(1700) // 8.7 + 0.2
    expect(active()).toBe(1)
    await advance(150)
    expect(active()).toBe(2)
  })

  it('stays put while paused', async () => {
    player = { currentTime: 2, isPlaying: false, updatedAt: 3 }
    await act(async () => {
      root.render(createElement(LyricsView))
    })
    await advance(10_000)
    expect(active()).toBe(0)
  })
})
