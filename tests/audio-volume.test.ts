// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { audioGraphBridge } from '../src/plugins/audio-graph/inject'

/**
 * Volume vs. the loudness normalizer. YouTube Music applies its volume slider to the <video> element, i.e. BEFORE our
 * Web Audio graph. With the normalizer (a compressor) in that graph, the slider used to be compressed away: measured
 * live, slider 30 -> 100 changed the output by only ~2-3 dB. The graph must cancel the element volume on the way in
 * and re-apply it after all dynamics, so the compressor only ever levels the music and the slider stays linear.
 */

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
  kind: string
  out: FakeNode[] = []
  gain = param(1)
  threshold = param(-24)
  knee = param(30)
  ratio = param(12)
  attack = param(0.003)
  release = param(0.25)
  frequency = param(350)
  Q = param(1)
  type = ''
  constructor(kind: string) {
    this.kind = kind
  }
  connect(n: FakeNode): FakeNode {
    this.out.push(n)
    return n
  }
  disconnect(): void {
    this.out = []
  }
}

let lastCtx: FakeCtx | null = null
class FakeCtx {
  state = 'running'
  currentTime = 0
  destination = new FakeNode('destination')
  source: FakeNode | null = null
  compressors: FakeNode[] = []
  constructor() {
    lastCtx = this
  }
  createMediaElementSource(): FakeNode {
    this.source = new FakeNode('source')
    return this.source
  }
  createBiquadFilter(): FakeNode {
    return new FakeNode('biquad')
  }
  createGain(): FakeNode {
    return new FakeNode('gain')
  }
  createAnalyser(): FakeNode {
    return new FakeNode('analyser')
  }
  createDynamicsCompressor(): FakeNode {
    const c = new FakeNode('compressor')
    this.compressors.push(c)
    return c
  }
  resume(): Promise<void> {
    return Promise.resolve()
  }
  suspend(): Promise<void> {
    return Promise.resolve()
  }
}

/** The single linear chain from the source to the destination. */
const chain = (ctx: FakeCtx): FakeNode[] => {
  const out: FakeNode[] = []
  let n: FakeNode | undefined = ctx.source!
  while (n) {
    out.push(n)
    n = n.out[0]
  }
  return out
}

const w = window as unknown as Record<string, any>
const listeners: [string, EventListenerOrEventListenerObject, boolean | AddEventListenerOptions | undefined][] = []
const realAdd = document.addEventListener.bind(document)
let video: HTMLVideoElement

beforeEach(() => {
  w['AudioContext'] = FakeCtx
  delete w['__ytmdAudio']
  document.addEventListener = ((t: string, l: EventListenerOrEventListenerObject, o?: boolean | AddEventListenerOptions) => {
    listeners.push([t, l, o])
    realAdd(t, l, o)
  }) as typeof document.addEventListener
  document.body.innerHTML = '<video></video>'
  video = document.querySelector('video') as HTMLVideoElement
  Object.defineProperty(video, 'paused', { configurable: true, get: () => false })
  new Function(`(${audioGraphBridge.toString()})();`)()
})
afterEach(() => {
  for (const [t, l, o] of listeners.splice(0)) document.removeEventListener(t, l, o)
  document.addEventListener = realAdd
  delete w['__ytmdAudio']
  delete w['AudioContext']
  lastCtx = null
})

const setVolume = (v: number, muted = false): void => {
  video.volume = v
  video.muted = muted
  video.dispatchEvent(new Event('volumechange'))
}
/** Total gain the compressor's input sees relative to the raw track (element volume x every gain before it). */
const intoCompressor = (): number => {
  const c = chain(lastCtx!)
  const firstComp = c.findIndex((n) => n.kind === 'compressor')
  const elementVolume = video.muted ? 0 : video.volume
  return c.slice(0, firstComp).reduce((g, n) => (n.kind === 'gain' ? g * n.gain.value : g), elementVolume)
}
/** Gain applied after the last compressor (the limiter), i.e. what the listener hears relative to the processed signal. */
const afterLimiter = (): number => {
  const c = chain(lastCtx!)
  const lastComp = c.map((n) => n.kind).lastIndexOf('compressor')
  return c.slice(lastComp + 1).reduce((g, n) => (n.kind === 'gain' ? g * n.gain.value : g), 1)
}

describe('audio graph: the volume slider survives the loudness normalizer', () => {
  it('feeds the normalizer the same level at every slider position', () => {
    setVolume(1)
    w['__ytmdAudio'].setDynamics({ normalize: true })
    expect(lastCtx).not.toBeNull()
    for (const v of [1, 0.7, 0.3, 0.1]) {
      setVolume(v)
      expect(intoCompressor()).toBeCloseTo(1, 6) // the old graph fed it 0.3 at slider 30, and compressed the slider away
    }
  })

  it('applies the slider after the limiter, linearly', () => {
    setVolume(1)
    w['__ytmdAudio'].setDynamics({ normalize: true })
    for (const v of [1, 0.5, 0.3, 0.1]) {
      setVolume(v)
      expect(afterLimiter()).toBeCloseTo(v, 6)
    }
    const c = chain(lastCtx!)
    expect(c[c.length - 1].kind).toBe('destination')
  })

  it('a graph built at a low volume is right from the first sample (no volumechange needed)', () => {
    video.volume = 0.25
    w['__ytmdAudio'].setDynamics({ normalize: true })
    expect(intoCompressor()).toBeCloseTo(1, 6)
    expect(afterLimiter()).toBeCloseTo(0.25, 6)
  })

  it('volume 0 and mute are silent without blowing up the input gain', () => {
    setVolume(1)
    w['__ytmdAudio'].setDynamics({ normalize: true })
    setVolume(0)
    expect(afterLimiter()).toBe(0)
    for (const n of chain(lastCtx!)) expect(Number.isFinite(n.gain.value)).toBe(true)
    setVolume(0.6, true)
    expect(afterLimiter()).toBe(0)
    setVolume(0.6, false)
    expect(afterLimiter()).toBeCloseTo(0.6, 6)
  })

  /** YouTube's per-track loudness, exactly as the live player response shapes it. */
  const player = (audioConfig: Record<string, number> | undefined): void => {
    const el = document.createElement('div')
    el.id = 'movie_player'
    ;(el as unknown as Record<string, unknown>).getPlayerResponse = () => ({ playerConfig: audioConfig ? { audioConfig } : {} })
    document.body.appendChild(el)
  }
  const trackGainDb = (): number => w['__ytmdAudio'].status().trackGainDb

  it('normalizes each track to the same loudness from YouTube\'s own loudness data', () => {
    player({ trackAbsoluteLoudnessLkfs: -8.39, loudnessDb: -1.39, loudnessTargetLkfs: -7 }) // a loud modern master
    setVolume(1)
    w['__ytmdAudio'].setDynamics({ normalize: true })
    expect(trackGainDb()).toBeCloseTo(-11 + 8.39, 2) // turned down 2.6 dB to the -11 LKFS target
    expect(intoCompressor()).toBeCloseTo(10 ** ((-11 + 8.39) / 20), 4)

    // next track is a quiet one: the change is picked up on the media events of the track switch
    document.getElementById('movie_player')!.remove()
    player({ trackAbsoluteLoudnessLkfs: -19 })
    video.dispatchEvent(new Event('loadedmetadata'))
    expect(trackGainDb()).toBeCloseTo(6, 2) // turned up the most a boost may be (8 dB wanted)
    document.getElementById('movie_player')!.remove()
    player({ trackAbsoluteLoudnessLkfs: -15 })
    video.dispatchEvent(new Event('loadedmetadata'))
    expect(trackGainDb()).toBeCloseTo(4, 2)
    expect(intoCompressor()).toBeCloseTo(10 ** (4 / 20), 4)
  })

  it('bounds the correction, falls back to loudnessDb, and does nothing without data or when off', () => {
    player({ trackAbsoluteLoudnessLkfs: -40 })
    setVolume(1)
    w['__ytmdAudio'].setDynamics({ normalize: true })
    expect(trackGainDb()).toBe(6) // never boost a near-silent track by 26 dB
    document.getElementById('movie_player')!.remove()
    player({ loudnessDb: 3, loudnessTargetLkfs: -7 }) // absolute = -4 LKFS
    video.dispatchEvent(new Event('loadedmetadata'))
    expect(trackGainDb()).toBeCloseTo(-7, 2)
    document.getElementById('movie_player')!.remove()
    player(undefined)
    video.dispatchEvent(new Event('loadedmetadata'))
    expect(trackGainDb()).toBe(0)
    player({ trackAbsoluteLoudnessLkfs: -8 })
    video.dispatchEvent(new Event('loadedmetadata'))
    w['__ytmdAudio'].setDynamics({ normalize: false })
    expect(trackGainDb()).toBe(0)
    expect(intoCompressor()).toBeCloseTo(1, 6)
  })

  it('louder masters are turned down more: the leveling is not undone by the compressor', () => {
    setVolume(1)
    const gains: number[] = []
    for (const lkfs of [-7, -9, -11, -13]) {
      document.getElementById('movie_player')?.remove()
      player({ trackAbsoluteLoudnessLkfs: lkfs })
      w['__ytmdAudio'].setDynamics({ normalize: true })
      video.dispatchEvent(new Event('loadedmetadata'))
      gains.push(trackGainDb())
    }
    expect(gains).toEqual([-4, -2, 0, 2])
    // the compressor after it only tames peaks: gentle ratio, no make-up gain that would re-level everything upwards
    const comp = lastCtx!.compressors[0]
    expect(comp.ratio.value).toBeLessThanOrEqual(3)
    expect(comp.threshold.value).toBeGreaterThanOrEqual(-20)
    const c = chain(lastCtx!)
    const makeup = c[c.indexOf(comp) + 1]
    expect(makeup.gain.value).toBe(1)
  })

  it('the normalizer switch really changes the processing, and off is transparent', () => {
    setVolume(1)
    w['__ytmdAudio'].setDynamics({ normalize: true })
    const comp = lastCtx!.compressors[0]
    expect(comp.ratio.value).toBeGreaterThan(1)
    expect(comp.threshold.value).toBeLessThan(-10)
    w['__ytmdAudio'].setDynamics({ normalize: false })
    expect(comp.ratio.value).toBe(1)
    expect(comp.threshold.value).toBe(0)
    expect(w['__ytmdAudio'].status().normalize).toBe(false)
  })
})

describe('audio graph: nothing processes the sound once every feature is off', () => {
  it('routes the source straight to the output when off, and back through the chain when switched on again', () => {
    setVolume(0.4)
    w['__ytmdAudio'].setDynamics({ normalize: true })
    const ctx = lastCtx!
    expect(chain(ctx).filter((n) => n.kind === 'compressor')).toHaveLength(2)
    expect(afterLimiter()).toBeCloseTo(0.4, 6)

    w['__ytmdAudio'].setDynamics({ normalize: false })
    expect(chain(ctx).map((n) => n.kind)).toEqual(['source', 'destination']) // the element volume alone sets the level
    setVolume(0.7) // the slider still works while bypassed (and is ready for the chain)

    w['__ytmdAudio'].setEq({ enabled: true, gains: [3], bassBoost: 0, boost: 100 })
    const c = chain(ctx)
    expect(c[0].kind).toBe('source')
    expect(c.at(-1)!.kind).toBe('destination')
    expect(c.filter((n) => n.kind === 'biquad')).toHaveLength(11)
    expect(ctx.destination.out).toEqual([])
    expect(intoCompressor()).toBeCloseTo(1, 6) // the slider is still cancelled on the way in ...
    expect(afterLimiter()).toBeCloseTo(0.7, 6) // ... and re-applied at the end
    expect(lastCtx).toBe(ctx) // no second context / source
  })
})

describe('Rust build (ytm_bridge.js): same volume order, and the normalization switch is wired', () => {
  const source = readFileSync(join(__dirname, '..', 'src-tauri', 'src', 'ytm_bridge.js'), 'utf8')
  beforeEach(() => {
    vi.useFakeTimers()
    delete w['__ytmdBridgeLoaded']
    new Function(source)()
  })
  afterEach(() => {
    vi.clearAllTimers()
    vi.useRealTimers()
    delete w['__ytmdBridgeLoaded']
  })
  const status = () => w['__ytmdAudioStatus']()

  it('builds the graph for normalization alone and keeps the slider out of the dynamics', () => {
    const el = document.createElement('div')
    el.id = 'movie_player'
    ;(el as unknown as Record<string, unknown>).getPlayerResponse = () => ({ playerConfig: { audioConfig: { trackAbsoluteLoudnessLkfs: -8 } } })
    document.body.appendChild(el)
    setVolume(1)
    w['__ytmdSetAudio']({ eqEnabled: false, eqPreset: 'flat', speed: 1, vizEnabled: false, normalize: true })
    expect(status().hooked).toBe(true)
    expect(status().trackGainDb).toBeCloseTo(-3, 6)
    for (const v of [1, 0.5, 0.3, 0.1]) {
      setVolume(v)
      expect(intoCompressor()).toBeCloseTo(10 ** (-3 / 20), 5)
      expect(afterLimiter()).toBeCloseTo(v, 6)
    }
    expect(lastCtx!.compressors[0].ratio.value).toBeGreaterThan(1)
    w['__ytmdSetAudio']({ normalize: false })
    expect(status().trackGainDb).toBe(0)
    expect(lastCtx!.compressors[0].ratio.value).toBe(1)
  })

  it('the Rust side actually sends the switch to the page', () => {
    const rs = readFileSync(join(__dirname, '..', 'src-tauri', 'src', 'plugins', 'appearance.rs'), 'utf8')
    expect(rs).toMatch(/__ytmdSetAudio\(\{\{[^"]*normalize: \{\}/)
    expect(rs).toMatch(/m\.get\("normalize"\)/)
  })
})
