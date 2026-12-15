// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/** The Rust build's page bridge (src-tauri/src/ytm_bridge.js): audio graph routing and the housekeeping timer. */
const bridge = readFileSync(join(__dirname, '..', 'src-tauri', 'src', 'ytm_bridge.js'), 'utf8')

type Param = { value: number; setTargetAtTime(v: number): void; setValueAtTime(v: number): void; cancelScheduledValues(): void }
const param = (v = 0): Param => {
  const p: Param = {
    value: v,
    setTargetAtTime: (x: number) => void (p.value = x),
    setValueAtTime: (x: number) => void (p.value = x),
    cancelScheduledValues: () => undefined
  }
  return p
}
class FakeNode {
  out: FakeNode[] = []
  gain = param(1)
  threshold = param(0)
  knee = param(0)
  ratio = param(1)
  attack = param(0)
  release = param(0)
  frequency = param(0)
  Q = param(1)
  type = ''
  frequencyBinCount = 64
  constructor(public kind: string) {}
  connect(n: FakeNode): FakeNode {
    this.out.push(n)
    return n
  }
  disconnect(): void {
    this.out = []
  }
  getByteFrequencyData(): void {}
}
let ctx: FakeCtx | null = null
class FakeCtx {
  state = 'running'
  currentTime = 0
  destination = new FakeNode('destination')
  sources = new Map<HTMLVideoElement, FakeNode>()
  biquads: FakeNode[] = []
  resumes = 0
  suspends = 0
  constructor() {
    ctx = this
  }
  createMediaElementSource(v: HTMLVideoElement): FakeNode {
    if (this.sources.has(v)) throw new Error('an element can only have one source')
    const s = new FakeNode('source')
    this.sources.set(v, s)
    return s
  }
  createBiquadFilter(): FakeNode {
    const b = new FakeNode('biquad')
    this.biquads.push(b)
    return b
  }
  createGain(): FakeNode {
    return new FakeNode('gain')
  }
  createAnalyser(): FakeNode {
    return new FakeNode('analyser')
  }
  createDynamicsCompressor(): FakeNode {
    return new FakeNode('compressor')
  }
  resume(): Promise<void> {
    this.resumes++
    this.state = 'running'
    return Promise.resolve()
  }
  suspend(): Promise<void> {
    this.suspends++
    this.state = 'suspended'
    return Promise.resolve()
  }
}
const kinds = (from: FakeNode): string[] => {
  const out: string[] = []
  for (let n: FakeNode | undefined = from; n; n = n.out[0]) out.push(n.kind)
  return out
}

const w = window as unknown as Record<string, any>
const posts: { kind: string; payload: unknown }[] = []
const added: [EventTarget, string, EventListenerOrEventListenerObject, boolean | AddEventListenerOptions | undefined][] = []
const realDocAdd = document.addEventListener.bind(document)
let paused = true
const makeVideo = (): HTMLVideoElement => {
  const v = document.createElement('video')
  Object.defineProperty(v, 'paused', { configurable: true, get: () => paused })
  return v
}

beforeEach(() => {
  vi.useFakeTimers()
  paused = true
  posts.length = 0
  w['AudioContext'] = FakeCtx
  w['chrome'] = { webview: { postMessage: (s: string) => posts.push(JSON.parse(s)) } }
  document.addEventListener = ((t: string, l: EventListenerOrEventListenerObject, o?: boolean | AddEventListenerOptions) => {
    added.push([document, t, l, o])
    realDocAdd(t, l, o)
  }) as typeof document.addEventListener
  document.body.innerHTML = ''
  document.body.appendChild(makeVideo())
  delete w['__ytmdBridgeLoaded']
  new Function(bridge)()
})
afterEach(() => {
  for (const [t, type, l, o] of added.splice(0)) t.removeEventListener(type, l, o)
  document.addEventListener = realDocAdd
  vi.clearAllTimers()
  vi.useRealTimers()
  delete w['__ytmdBridgeLoaded']
  delete w['AudioContext']
  delete w['chrome']
  ctx = null
})

const video = (): HTMLVideoElement => document.querySelector('video') as HTMLVideoElement
const sourceOf = (v: HTMLVideoElement): FakeNode => ctx!.sources.get(v)!

describe('audio graph', () => {
  it('sends the equalizer gains, bass shelf and booster through the full chain', () => {
    const gains = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]
    w.__ytmdSetAudio({ eqEnabled: true, eqPreset: 'custom', gains, bassBoost: 4, boost: 150, speed: 1, vizEnabled: false, normalize: false })
    const chain = kinds(sourceOf(video()))
    expect(chain[0]).toBe('source')
    expect(chain.filter((k) => k === 'biquad')).toHaveLength(11)
    expect(chain.at(-1)).toBe('destination')
    const [bass, ...bands] = ctx!.biquads
    expect(bass.type).toBe('lowshelf')
    expect(bass.gain.value).toBe(4)
    expect(bands.map((b) => b.gain.value)).toEqual(gains)
    expect(bands[0].type).toBe('lowshelf')
    expect(bands[9].type).toBe('highshelf')
    expect(bands.map((b) => b.frequency.value)).toEqual([31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000])
  })

  it('a preset alone (no gains sent) uses the full preset table', () => {
    w.__ytmdSetAudio({ eqEnabled: true, eqPreset: 'late-night' })
    expect(ctx!.biquads.slice(1).map((b) => b.gain.value)).toEqual([-2, -1, 0, 1, 1, 0, -1, -2, -3, -4])
  })

  it('builds nothing for a flat equalizer, and bypasses the processing once it is not needed', () => {
    w.__ytmdSetAudio({ eqEnabled: true, eqPreset: 'flat', gains: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0], bassBoost: 0, boost: 100 })
    expect(ctx).toBeNull()
    w.__ytmdSetAudio({ gains: [3, 0, 0, 0, 0, 0, 0, 0, 0, 0] })
    expect(kinds(sourceOf(video())).length).toBeGreaterThan(10)
    w.__ytmdSetAudio({ eqEnabled: false })
    expect(kinds(sourceOf(video()))).toEqual(['source', 'destination'])
    w.__ytmdSetAudio({ vizEnabled: true })
    w.__ytmdSetVizDemand(true)
    expect(kinds(sourceOf(video()))).toEqual(['source', 'analyser', 'destination'])
  })

  it('follows a replaced <video> and resumes on play, suspends a while after pause', () => {
    w.__ytmdSetAudio({ normalize: true })
    const first = video()
    expect(kinds(sourceOf(first)).length).toBeGreaterThan(10)
    const second = makeVideo()
    first.replaceWith(second)
    paused = false
    ctx!.state = 'suspended'
    second.dispatchEvent(new Event('play'))
    expect(sourceOf(first).out).toHaveLength(0)
    expect(kinds(sourceOf(second)).length).toBeGreaterThan(10)
    expect(ctx!.resumes).toBe(1)
    paused = true
    second.dispatchEvent(new Event('pause'))
    vi.advanceTimersByTime(9000)
    expect(ctx!.suspends).toBe(0)
    vi.advanceTimersByTime(2000)
    expect(ctx!.suspends).toBe(1)
  })
})

describe('housekeeping', () => {
  it('stops while paused in the tray and starts again on play', () => {
    const count = vi.getTimerCount()
    w.__ytmdSetPolicy('tray-paused')
    expect(vi.getTimerCount()).toBe(count - 1)
    posts.length = 0
    vi.advanceTimersByTime(10_000)
    expect(posts).toHaveLength(0)
    paused = false
    video().dispatchEvent(new Event('play'))
    expect(vi.getTimerCount()).toBeGreaterThanOrEqual(count)
    w.__ytmdSetPolicy('foreground')
    expect(vi.getTimerCount()).toBeGreaterThanOrEqual(count)
  })

  it('never posts focus ("editing") messages and does not resend an unchanged visualizer frame', () => {
    const input = document.createElement('input')
    document.body.appendChild(input)
    input.focus()
    input.blur()
    w.__ytmdSetAudio({ vizEnabled: true })
    w.__ytmdSetVizDemand(true)
    vi.advanceTimersByTime(500)
    expect(posts.filter((p) => p.kind === 'editing')).toHaveLength(0)
    expect(posts.filter((p) => p.kind === 'viz')).toHaveLength(1)
  })
})
