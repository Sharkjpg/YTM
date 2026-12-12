// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { expect, test, vi } from 'vitest'

const bridge = readFileSync('src-tauri/src/ytm_bridge.js', 'utf8')

test('visualizer requires demand and reuses its frequency buffer', () => {
  vi.useFakeTimers()
  const buffers: Uint8Array[] = []
  const node = { connect() {}, gain: {}, frequency: {}, Q: {} }
  class Audio {
    destination = node
    createMediaElementSource() { return node }
    createBiquadFilter() { return node }
    createAnalyser() {
      return { ...node, frequencyBinCount: 64, getByteFrequencyData: (b: Uint8Array) => buffers.push(b) }
    }
  }
  document.body.innerHTML = '<video></video><div id="movie_player"></div>'
  const quality = vi.fn()
  Object.assign(document.getElementById('movie_player')!, { getVolume: () => 50, setPlaybackQuality: quality })
  const w = Object.assign(window, { AudioContext: Audio }) as unknown as {
    __ytmdSetAudio(c: object): void
    __ytmdSetVizDemand(active: boolean): void
    __ytmdSetLowPower(low: boolean): void
  }
  try {
    window.eval(bridge)
    w.__ytmdSetAudio({ vizEnabled: true })
    vi.advanceTimersByTime(100)
    expect(buffers).toHaveLength(0)
    w.__ytmdSetVizDemand(true)
    vi.advanceTimersByTime(100)
    expect(buffers).toHaveLength(3)
    expect(buffers[0]).toBe(buffers[2])
    w.__ytmdSetVizDemand(false)
    vi.advanceTimersByTime(100)
    expect(buffers).toHaveLength(3)
    w.__ytmdSetLowPower(true)
    w.__ytmdSetLowPower(true)
    expect(quality).toHaveBeenCalledTimes(1)
  } finally {
    vi.useRealTimers()
  }
})
