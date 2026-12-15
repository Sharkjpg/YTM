// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { bridgeSource } from '../src/plugins/lyrics/better-lyrics/source'
import { heldTime } from '../src/shared/lyrics'
import type { LyricLine } from '../src/shared/types'

/**
 * Clicking a lyric line in the in-page Better Lyrics view. These tests run the real page script in jsdom with a fake
 * YouTube player (`movie_player.seekTo` and a <video>), click the real rendered rows, and look at what the player was
 * asked to do and which row is highlighted.
 */

const w = window as unknown as Record<string, any>
const PAD = 0.02 // the small lead the view adds so the clicked line is already "active" when playback lands

class FakeResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

let seekTo: ReturnType<typeof vi.fn>
let media = { time: 0, duration: Number.NaN, paused: true }
let events: Record<string, unknown>[] = []

const A: LyricLine[] = [
  { time: 1, text: 'a one' },
  { time: 5, text: 'a two' },
  { time: 9, text: 'a three' },
  { time: 13, text: 'a four' }
]
const B: LyricLine[] = [
  { time: 2, text: 'b one' },
  { time: 20, text: 'b two' },
  { time: 40, text: 'b three' }
]

const payload = (over: Partial<{ key: string; status: string; offset: number; lines: LyricLine[]; title: string }> = {}) => ({
  key: 'key-a',
  status: 'synced',
  source: 'lrclib',
  title: 'Song A',
  artist: 'Artist',
  art: '',
  offset: 0,
  lines: A,
  ...over
})
const bl = () => w['__ytmdBL']
const rows = (): HTMLElement[] => Array.from(document.querySelectorAll<HTMLElement>('#ytmd-bl .bl-line'))
const active = (): number => rows().findIndex((r) => r.classList.contains('active'))
const click = (el: Element): void => void el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
const frames = (ms: number) => vi.advanceTimersByTimeAsync(ms)

/** Shows the view (theater mode makes it visible without YouTube's tab layout) and lets the frame loop run. */
async function show(): Promise<void> {
  bl().setTheater(true)
  await frames(1200)
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] })
  ;(window as unknown as Record<string, unknown>)['ResizeObserver'] = FakeResizeObserver
  ;(globalThis as unknown as Record<string, unknown>)['ResizeObserver'] = FakeResizeObserver
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => false })
  window.requestAnimationFrame = ((cb: FrameRequestCallback) => window.setTimeout(() => cb(performance.now()), 16) as unknown as number) as typeof window.requestAnimationFrame
  window.cancelAnimationFrame = ((id: number) => window.clearTimeout(id)) as typeof window.cancelAnimationFrame

  media = { time: 2, duration: Number.NaN, paused: true }
  seekTo = vi.fn()
  document.body.innerHTML = '<div id="movie_player"></div><video></video>'
  ;(document.getElementById('movie_player') as unknown as { seekTo: unknown }).seekTo = seekTo
  const video = document.querySelector('video')!
  Object.defineProperty(video, 'currentTime', { configurable: true, get: () => media.time, set: (v: number) => void (media.time = v) })
  Object.defineProperty(video, 'duration', { configurable: true, get: () => media.duration })
  Object.defineProperty(video, 'paused', { configurable: true, get: () => media.paused })

  events = []
  window.addEventListener('__ytmd:lyrics', ((e: CustomEvent) => void events.push(JSON.parse(e.detail))) as EventListener)
  new Function(bridgeSource())()
})
afterEach(() => {
  try {
    bl()?.destroy()
  } catch {
    /* already gone */
  }
  vi.useRealTimers()
})

describe('clicking a lyric line seeks the player to that line', () => {
  it('asks the player for the line time (plus the small lead), once per click', async () => {
    await show()
    bl().setLyrics(payload())
    click(rows()[2])
    expect(seekTo).toHaveBeenCalledTimes(1)
    expect(seekTo).toHaveBeenCalledWith(9 + PAD, true)
  })

  it('a click on a word inside the line is the same single click on that line (no double seek)', async () => {
    await show()
    bl().setLyrics(payload())
    click(rows()[1].querySelector('.bl-w')!)
    expect(seekTo).toHaveBeenCalledTimes(1)
    expect(seekTo).toHaveBeenCalledWith(5 + PAD, true)
  })

  it('a double click seeks to the same place both times and never throws', async () => {
    await show()
    bl().setLyrics(payload())
    click(rows()[3])
    click(rows()[3])
    expect(seekTo.mock.calls.map((c) => c[0])).toEqual([13 + PAD, 13 + PAD])
    expect(active()).toBe(3)
  })

  it('adds the song\'s sync offset (positive = lyrics later, so the media time is later)', async () => {
    await show()
    bl().setLyrics(payload({ offset: 0.5 }))
    click(rows()[1])
    expect(seekTo).toHaveBeenLastCalledWith(5 + 0.5 + PAD, true)
    bl().setLyrics(payload({ offset: -0.5 }))
    click(rows()[1])
    expect(seekTo).toHaveBeenLastCalledWith(5 - 0.5 + PAD, true)
  })

  it('adds the global timing offset on top of the song\'s own', async () => {
    await show()
    bl().setConfig({ globalOffset: 0.25 })
    bl().setLyrics(payload({ offset: 0.5 }))
    click(rows()[2])
    expect(seekTo).toHaveBeenLastCalledWith(9 + 0.5 + 0.25 + PAD, true)
  })

  it('uses the offset as it is NOW after the user nudged it with the pill buttons', async () => {
    await show()
    bl().setLyrics(payload())
    const plus = document.querySelector<HTMLElement>('#ytmd-bl .bl-offset .bl-btn:last-child')!
    click(plus)
    click(plus) // +0.2 s
    click(rows()[2])
    expect(seekTo).toHaveBeenLastCalledWith(9 + 0.2 + PAD, true)
    expect(events.filter((e) => e['type'] === 'offset').at(-1)).toMatchObject({ key: 'key-a', offset: 0.2 })
  })

  it('never seeks before the start of the song', async () => {
    await show()
    bl().setLyrics(payload({ offset: -5, lines: [{ time: 1, text: 'early' }, { time: 30, text: 'late' }] }))
    click(rows()[0])
    expect(seekTo).toHaveBeenLastCalledWith(0, true)
  })

  it('never seeks past the end of the song', async () => {
    media.duration = 100
    await show()
    bl().setLyrics(payload({ offset: 10, lines: [{ time: 1, text: 'x' }, { time: 99, text: 'last' }] }))
    click(rows()[1])
    expect(seekTo).toHaveBeenLastCalledWith(99.75, true)
  })

  it('falls back to the <video> element when the YouTube player is not there', async () => {
    document.getElementById('movie_player')!.remove()
    await show()
    bl().setLyrics(payload())
    click(rows()[1])
    expect(media.time).toBeCloseTo(5 + PAD, 5)
  })

  it('an instrumental gap row (blank line) can be clicked too', async () => {
    await show()
    bl().setLyrics(payload({ lines: [{ time: 1, text: 'sing' }, { time: 6, text: '' }, { time: 12, text: 'sing again' }] }))
    click(rows()[1])
    expect(seekTo).toHaveBeenLastCalledWith(6 + PAD, true)
  })
})

describe('the highlight follows a click immediately and does not fight playback', () => {
  it('highlights the clicked line at once, before the player has moved', async () => {
    await show()
    bl().setLyrics(payload())
    await frames(100)
    expect(active()).toBe(0) // the player is at 2 s: line 1
    click(rows()[2])
    expect(active()).toBe(2) // no frame has run yet
  })

  it('keeps it there while the player still reports the old position (no snap back, no scroll fight)', async () => {
    await show()
    bl().setLyrics(payload())
    await frames(100)
    click(rows()[3])
    for (let i = 0; i < 20; i++) {
      await frames(50) // a second of frames with the player stuck at 2 s
      expect(active()).toBe(3)
    }
  })

  it('stays on the clicked line once the player arrives, and then plays on from there', async () => {
    media.paused = false
    await show()
    bl().setLyrics(payload())
    await frames(100)
    click(rows()[2])
    media.time = 9.1 // the player landed
    await frames(200)
    expect(active()).toBe(2)
    media.time = 13.5 // and keeps playing (4.4 s of it): the next line takes over normally
    await frames(4400)
    expect(active()).toBe(3)
  })

  it('goes back to the real position if the seek never lands (nothing stays pinned forever)', async () => {
    await show()
    bl().setLyrics(payload())
    await frames(100)
    click(rows()[3])
    expect(active()).toBe(3)
    await frames(2300)
    expect(active()).toBe(0)
  })

  it('a manual scroll before the click is cancelled by it: the view follows the clicked line again', async () => {
    await show()
    bl().setLyrics(payload())
    scrollWheel()
    expect(document.querySelector('#ytmd-bl .bl-resume')!.classList.contains('show')).toBe(true)
    click(rows()[1])
    expect(document.querySelector('#ytmd-bl .bl-resume')!.classList.contains('show')).toBe(false)
  })

  function scrollWheel(): void {
    document.querySelector('#ytmd-bl .bl-scroll')!.dispatchEvent(new WheelEvent('wheel', { deltaY: 120, bubbles: true, cancelable: true }))
  }
})

describe('clicking across track changes', () => {
  it('after a track change a click uses the NEW song\'s times, not the old one\'s', async () => {
    await show()
    bl().setLyrics(payload())
    click(rows()[2])
    seekTo.mockClear()
    bl().setLyrics(payload({ key: 'key-b', title: 'Song B', lines: B }))
    expect(rows().map((r) => r.textContent)).toEqual(['b one', 'b two', 'b three'])
    click(rows()[1])
    expect(seekTo).toHaveBeenCalledTimes(1)
    expect(seekTo).toHaveBeenCalledWith(20 + PAD, true)
  })

  it('a row of the previous song that is still in someone\'s hand does nothing after the change', async () => {
    await show()
    bl().setLyrics(payload())
    const stale = rows()[2]
    bl().setLyrics(payload({ key: 'key-b', title: 'Song B', lines: B }))
    click(stale) // detached: its click cannot reach the list any more
    expect(seekTo).not.toHaveBeenCalled()
  })

  it('while the next song is still being looked up there is nothing to click, and clicking the message is harmless', async () => {
    await show()
    bl().setLyrics(payload())
    bl().pending()
    expect(rows()).toHaveLength(0)
    expect(() => click(document.querySelector('#ytmd-bl .bl-message')!)).not.toThrow()
    expect(() => click(document.querySelector('#ytmd-bl .bl-lines')!)).not.toThrow()
    expect(seekTo).not.toHaveBeenCalled()
  })

  it('a click right before a track change does not steer the highlight of the next song', async () => {
    await show()
    bl().setLyrics(payload())
    await frames(100)
    click(rows()[3]) // pinned to 13 s of song A
    bl().setLyrics(payload({ key: 'key-b', title: 'Song B', lines: B }))
    await frames(300)
    expect(active()).toBe(0) // song B at the player's real 2 s, not song A's pinned position
  })

  it('rapid track changes with clicks in between never throw or seek with stale times', async () => {
    await show()
    for (let n = 0; n < 6; n++) {
      const lines = n % 2 ? B : A
      bl().setLyrics(payload({ key: `key-${n}`, lines }))
      if (n % 3 === 0) bl().pending()
      else click(rows()[1])
    }
    // every seek that did happen was for a line that existed in the lyrics on screen at that moment
    const allowed = new Set([...A, ...B].map((l) => l.time + PAD))
    for (const [t] of seekTo.mock.calls) expect(allowed.has(t as number)).toBe(true)
  })

  it('a refreshed lookup under the same key rebuilds the rows, so clicks use the refreshed times', async () => {
    await show()
    bl().setLyrics(payload({ lines: [{ time: 1, text: 'x' }, { time: 5, text: 'y' }] }))
    bl().setLyrics(payload({ lines: [{ time: 1, text: 'x' }, { time: 7, text: 'y' }] })) // same key, same count, new timing
    click(rows()[1])
    expect(seekTo).toHaveBeenLastCalledWith(7 + PAD, true)
  })
})

describe('clicking when there is nothing to seek to', () => {
  it('does nothing for plain (unsynced) lyrics', async () => {
    await show()
    bl().setLyrics(payload({ status: 'plain', lines: [{ time: -1, text: 'just words' }, { time: -1, text: 'more words' }] }))
    expect(rows()).toHaveLength(2)
    rows().forEach(click)
    expect(seekTo).not.toHaveBeenCalled()
    expect(active()).toBe(-1)
  })

  it.each(['idle', 'loading', 'none', 'offline'])('does nothing in the "%s" state', async (status) => {
    await show()
    bl().setLyrics(payload({ status, lines: [] }))
    expect(rows()).toHaveLength(0)
    expect(() => click(document.querySelector('#ytmd-bl .bl-lines')!)).not.toThrow()
    expect(seekTo).not.toHaveBeenCalled()
  })

  it('does nothing for a synced answer with no lines, and survives garbage payloads', async () => {
    await show()
    bl().setLyrics(payload({ lines: [] }))
    expect(() => click(document.querySelector('#ytmd-bl .bl-lines')!)).not.toThrow()
    expect(() => bl().setLyrics(null)).not.toThrow()
    expect(() => bl().setLyrics({ lines: 'nope' })).not.toThrow()
    expect(seekTo).not.toHaveBeenCalled()
  })

  it('ignores a row whose time is not a usable number', async () => {
    await show()
    bl().setLyrics(payload({ lines: [{ time: Number.NaN, text: 'broken' } as LyricLine, { time: 4, text: 'fine' }] }))
    click(rows()[0])
    expect(seekTo).not.toHaveBeenCalled()
    click(rows()[1])
    expect(seekTo).toHaveBeenCalledTimes(1)
  })

  it('in Native mode (YouTube\'s own lyrics) our lines do not seek; back in Better mode they do', async () => {
    await show()
    bl().setLyrics(payload())
    bl().setConfig({ better: false })
    click(rows()[2])
    expect(seekTo).not.toHaveBeenCalled()
    bl().setConfig({ better: true })
    click(rows()[2])
    expect(seekTo).toHaveBeenCalledTimes(1)
  })
})

describe('heldTime (where playback is right after a jump)', () => {
  const hold = { target: 30, at: 1000 }

  it('is the reported position when nothing was clicked', () => {
    expect(heldTime(null, 12, 5000, true)).toEqual({ time: 12, held: false })
  })
  it('trusts the clicked target while the player still reports the old position', () => {
    expect(heldTime(hold, 2, 1100, false)).toEqual({ time: 30, held: true })
  })
  it('lets the target advance with playback while it waits', () => {
    const r = heldTime(hold, 2, 1500, true)
    expect(r.held).toBe(true)
    expect(r.time).toBeCloseTo(30.5, 5)
  })
  it('lets go once the player is where the target should be', () => {
    expect(heldTime(hold, 30.1, 1100, false)).toEqual({ time: 30.1, held: false })
    expect(heldTime(hold, 30.9, 1500, true)).toEqual({ time: 30.9, held: false })
  })
  it('lets go after two seconds even if the seek never landed', () => {
    expect(heldTime(hold, 2, 3000, false)).toEqual({ time: 2, held: false })
  })
  it('survives garbage', () => {
    expect(heldTime({ target: Number.NaN, at: 0 }, 7, 10, true)).toEqual({ time: 7, held: false })
    expect(heldTime(hold, Number.NaN, 1100, true).held).toBe(true)
  })
})

describe('while playing, frames only run while something on screen moves', () => {
  let rafs = 0
  const playFrom = (start: number): void => {
    const t0 = performance.now()
    media.paused = false
    const video = document.querySelector('video')!
    Object.defineProperty(video, 'currentTime', { configurable: true, get: () => start + (performance.now() - t0) / 1000, set: () => undefined })
    video.dispatchEvent(new Event('play'))
  }
  beforeEach(() => {
    rafs = 0
    const raf = window.requestAnimationFrame
    window.requestAnimationFrame = ((cb: FrameRequestCallback) => (rafs++, raf(cb))) as typeof window.requestAnimationFrame
  })
  const word = (): string => (rows()[0].querySelectorAll<HTMLElement>('.bl-w')[1].style.getPropertyValue('--p') || '')

  it('line-synced lyrics: no frame loop between line starts, yet each line still switches on time', async () => {
    await show()
    bl().setLyrics(payload())
    playFrom(2)
    await frames(100)
    expect(active()).toBe(0)
    rafs = 0
    await frames(2800) // t = 4.9 s: still line 1 (the old loop drew ~175 frames here)
    expect(active()).toBe(0)
    expect(rafs).toBeLessThanOrEqual(4)
    await frames(150) // t = 5.05 s
    expect(active()).toBe(1)
  })

  it('a playback rate is taken into account when sleeping until the next line', async () => {
    await show()
    bl().setLyrics(payload())
    const video = document.querySelector('video')!
    Object.defineProperty(video, 'playbackRate', { configurable: true, get: () => 2 })
    const t0 = performance.now()
    media.paused = false
    Object.defineProperty(video, 'currentTime', { configurable: true, get: () => 2 + ((performance.now() - t0) / 1000) * 2, set: () => undefined })
    video.dispatchEvent(new Event('play'))
    await frames(1400) // t = 4.8 s
    expect(active()).toBe(0)
    await frames(150) // t = 5.1 s
    expect(active()).toBe(1)
  })

  it('word-synced lyrics animate every frame during the sweep only, and end fully sung', async () => {
    await show()
    const lines: LyricLine[] = [
      { time: 1, end: 3, text: 'one two', words: [{ time: 1, text: 'one ' }, { time: 2, text: 'two' }] },
      { time: 8, text: 'later' }
    ]
    bl().setLyrics(payload({ lines }))
    playFrom(1.5)
    rafs = 0
    await frames(1000) // t = 2.5: mid sweep of the second word
    expect(rafs).toBeGreaterThan(40)
    expect(Number(word())).toBeGreaterThan(0)
    expect(Number(word())).toBeLessThan(112)
    await frames(600) // t = 3.1: the line has been sung
    expect(word()).toBe('112')
    rafs = 0
    await frames(3000) // t = 6.1: nothing moves until the next line
    expect(rafs).toBeLessThanOrEqual(4)
    expect(rows()[0].classList.contains('rest')).toBe(true) // still the active line, resting since end + 1 s
  })

  it('plain lyrics and Native mode draw nothing per frame while playing', async () => {
    await show()
    bl().setLyrics(payload({ status: 'plain', lines: [{ time: -1, text: 'just words' }] }))
    playFrom(2)
    await frames(100)
    rafs = 0
    await frames(3000)
    expect(rafs).toBeLessThanOrEqual(4)
    bl().setLyrics(payload())
    bl().setConfig({ better: false })
    await frames(100)
    rafs = 0
    await frames(3000)
    expect(rafs).toBeLessThanOrEqual(4)
  })
})
