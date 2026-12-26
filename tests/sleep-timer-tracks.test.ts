/** Covers the sleep timer's "stop after N songs" mode: counting, ads, skips, cancel, final fade and command registration. */
import { beforeEach, expect, it } from 'vitest'
import { sleepTimerPlugin } from '../src/plugins/sleep-timer'
import { SleepTimer, type TimerPlayerState } from '../src/plugins/sleep-timer/timer'

// Shared fixture: fake player, clock (ms), pause counter and the timer under test.
let state: TimerPlayerState, clock: number, pauses: number, timer: SleepTimer

// Applies a player update, then ticks once like the plugin's interval.
const update = (patch: Partial<TimerPlayerState> = {}): void => (Object.assign(state, patch), timer.tick())
// Fresh fakes so no test inherits state from another.
beforeEach(() => {
  state = { videoId: 'a', duration: 200, currentTime: 0, volume: 80 }
  clock = pauses = 0
  timer = new SleepTimer({ now: () => clock, getState: () => ({ ...state }), setVolume: (v) => void (state.volume = v), pause: () => void pauses++ })
})

// A count of two must survive non-song changes and pause only at the end of the second song, with the fade applied there.
it('fades and ends after the second song, ignoring duplicates, seeks and ads', () => {
  timer.start({ kind: 'tracks', count: 2 })
  // Move the position forward, repeat it, seek back and reach the end, all under one video id.
  for (const currentTime of [50, 50, 10, 199.9]) update({ currentTime }) // same song: the count must hold
  update({ videoId: 'ad', isAd: true })
  expect(timer.status().mode).toEqual({ kind: 'tracks', count: 2 })
  update({ videoId: 'b', isAd: false, currentTime: 0 })
  clock = 3000 // past the settling deadline
  update({ currentTime: 195 })
  expect(state.volume).toBe(40)
  update({ videoId: 'ad', isAd: true, currentTime: 199.9 }) // an ad inside the last song undoes the fade
  expect([pauses, state.volume]).toEqual([0, 80])
  update({ videoId: 'b', isAd: false, currentTime: 199.7 })
  expect([pauses, timer.status().active]).toEqual([1, false])
})
it('counts each skip from the first real song, and trusts a late position only after it settles', () => {
  Object.assign(state, { videoId: 'ad', isAd: true })
  timer.start({ kind: 'tracks', count: 3 })
  // The ad leaves 'a' as the first counted song, so 'b' and 'c' are skips that use up the count without pausing yet.
  for (const videoId of ['a', 'b', 'c']) update({ videoId, isAd: false }) // first song, then two skips
  expect(pauses).toBe(0)
  update({ videoId: 'd' })
  expect(pauses).toBe(1)
  timer.start({ kind: 'tracks', count: 2 })
  update({ videoId: 'e', currentTime: 199.9 }) // stale time of the previous song under the new id: no pause
  expect(pauses).toBe(1)
  clock = 3000 // past the settling deadline, so the same position is now a real seek
  update()
  expect(pauses).toBe(2)
})
it('cancel and another mode clear the count; bad counts are rejected', () => {
  expect(timer.start({ kind: 'tracks', count: NaN })).toBe(false)
  timer.start({ kind: 'tracks', count: 2 })
  timer.cancel()
  expect(timer.status().mode).toBeNull()
  timer.start({ kind: 'tracks', count: 5 })
  timer.start({ kind: 'end-of-track' })
  update({ videoId: 'b' }) // end-of-track still pauses on the next song change
  expect(pauses).toBe(1)
})
// Runs the real plugin with a minimal context, so the command ids and their song counts are exercised.
it('registers 2, 3 and 5 song commands that start a count', () => {
  const commands = new Map<string, () => unknown>()
  let mode: unknown
  const ctx = { services: { store: { getState: () => state } }, settings: { get: () => ({}) }, onAction: () => {}, setStatus: (s: { mode?: string }) => (mode = s.mode), registerCommands: (list: { id: string; run: () => unknown }[]) => list.forEach((c) => commands.set(c.id, c.run)) }
  const stop = sleepTimerPlugin.start!(ctx as never) as () => void
  // Each command must exist under its id and report its own song count in the status.
  for (const n of [2, 3, 5]) {
    commands.get(`sleep:start:songs:${n}`)!()
    expect(mode).toBe(`${n} songs`)
  }
  stop() // clears the tick interval
})
