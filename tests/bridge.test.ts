// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { playerBridge } from '../src/preload/inject/ytm-player-bridge'

/**
 * Runs the real bridge exactly how production does: serialized with toString()
 * and evaluated in the page, against a fake YTM DOM + movie_player.
 */

interface FakePlayer extends HTMLElement {
  vol: number
  muted: boolean
}

function setupDom(opts: { player?: boolean; likeStatus?: string } = {}): { player: FakePlayer | null; video: HTMLVideoElement } {
  document.body.innerHTML = `
    <ytmusic-player-bar>
      <div class="title">Bar Title</div>
      <div class="byline">Bar Artist • Bar Album • 2020</div>
      <ytmusic-like-button-renderer id="like-button-renderer" like-status="${opts.likeStatus ?? 'INDIFFERENT'}">
        <div id="button-shape-like"><button aria-label="Like"></button></div>
        <div id="button-shape-dislike"><button aria-label="Dislike"></button></div>
      </ytmusic-like-button-renderer>
      <div class="previous-button"></div>
      <div class="next-button"></div>
      <div id="volume-slider"></div>
    </ytmusic-player-bar>
    <video class="html5-main-video"></video>`
  const video = document.querySelector('video') as HTMLVideoElement
  let player: FakePlayer | null = null
  if (opts.player !== false) {
    player = document.createElement('div') as unknown as FakePlayer
    player.id = 'movie_player'
    player.vol = 40
    player.muted = false
    Object.assign(player, {
      getVolume: () => player!.vol,
      setVolume: (v: number) => {
        player!.vol = v
        video.dispatchEvent(new Event('volumechange'))
      },
      isMuted: () => player!.muted,
      mute: () => {
        player!.muted = true
        video.dispatchEvent(new Event('volumechange'))
      },
      unMute: () => {
        player!.muted = false
        video.dispatchEvent(new Event('volumechange'))
      },
      playVideo: vi.fn(),
      pauseVideo: vi.fn(),
      getVideoData: () => ({ video_id: 'vid12345678', title: 'Real Title', author: 'Real Artist' })
    })
    document.body.appendChild(player)
  }
  return { player, video }
}

function inject(): { exec: (cmd: unknown) => Promise<any>; snapshot: () => any } {
  const w = window as any
  delete w.__ytmd
  // eslint-disable-next-line no-eval
  window.eval(`(${playerBridge.toString()})();`)
  return w.__ytmd
}

// The bridge listens on the document (media events do not bubble) and the document outlives each test:
// remove what an earlier injection registered so one test never hears another's bridge.
const docListeners: [string, EventListenerOrEventListenerObject, boolean | AddEventListenerOptions | undefined][] = []
const realAddDocListener = document.addEventListener.bind(document)
document.addEventListener = ((t: string, l: EventListenerOrEventListenerObject, o?: boolean | AddEventListenerOptions) => {
  docListeners.push([t, l, o])
  realAddDocListener(t, l, o)
}) as typeof document.addEventListener

beforeEach(() => {
  vi.useRealTimers()
  for (const [t, l, o] of docListeners.splice(0)) document.removeEventListener(t, l, o)
  delete (window as any).__ytmd
})

describe('player bridge (in-page)', () => {
  it('routes bar surface clicks through the native player arrow once, not links, sliders or controls', () => {
    setupDom()
    const bar = document.querySelector('ytmusic-player-bar')!
    bar.insertAdjacentHTML('beforeend', `<div class="toggle-player-page-button"><button></button></div>
      <img><a href="#artist">Artist</a><button class="ytmd-bar-btn"><span></span></button><div id="progress-bar"></div>`)
    const toggle = vi.fn()
    bar.querySelector('.toggle-player-page-button button')!.addEventListener('click', toggle)
    inject()
    const tap = (el: Element): void => (el as HTMLElement).click()
    tap(bar)
    tap(bar.querySelector('.title')!)
    tap(bar.querySelector('img')!)
    expect(toggle).toHaveBeenCalledTimes(3)
    bar.querySelectorAll('a, .ytmd-bar-btn span, #progress-bar, #volume-slider, .next-button').forEach(tap)
    expect(toggle).toHaveBeenCalledTimes(3)
    tap(bar.querySelector('.toggle-player-page-button button')!)
    expect(toggle).toHaveBeenCalledTimes(4)
  })

  it('survives serialization via toString() and exposes the API', () => {
    setupDom()
    const bridge = inject()
    expect(typeof bridge.exec).toBe('function')
    expect(typeof bridge.snapshot).toBe('function')
  })

  it('snapshot uses movie_player for volume and track data, with DOM fallbacks for the rest', () => {
    setupDom()
    const s = inject().snapshot()
    expect(s).toMatchObject({
      hasTrack: true,
      videoId: 'vid12345678',
      title: 'Real Title',
      artist: 'Real Artist',
      album: 'Bar Album',
      volume: 40,
      isMuted: false,
      isPlaying: false,
      likeState: 'INDIFFERENT'
    })
  })

  it('setVolume always lands on an integer 0..100 and syncs the on-screen slider', async () => {
    const { player } = setupDom()
    const slider = document.querySelector('#volume-slider') as any
    const bridge = inject()
    expect((await bridge.exec({ type: 'setVolume', volume: 150 })).volume).toBe(100)
    expect(player!.vol).toBe(100)
    expect(slider.value).toBe(100)
    expect((await bridge.exec({ type: 'setVolume', volume: 33.6 })).volume).toBe(34)
    expect(slider.value).toBe(34)
    expect((await bridge.exec({ type: 'setVolume', volume: -20 })).volume).toBe(0)
    expect((await bridge.exec({ type: 'setVolume', volume: 'nope' })).volume).toBe(0)
  })

  it('mute / unmute never lose the previous volume', async () => {
    const { player } = setupDom()
    const bridge = inject()
    await bridge.exec({ type: 'setVolume', volume: 72 })
    let s = await bridge.exec({ type: 'mute' })
    expect(s).toMatchObject({ isMuted: true, volume: 72 })
    s = await bridge.exec({ type: 'unmute' })
    expect(s).toMatchObject({ isMuted: false, volume: 72 })

    // Player sitting at 0 while muted: unmute must restore the last audible level.
    await bridge.exec({ type: 'mute' })
    player!.vol = 0
    s = await bridge.exec({ type: 'unmute' })
    expect(s.isMuted).toBe(false)
    expect(s.volume).toBe(72)
  })

  it('setting a volume while muted unmutes', async () => {
    setupDom()
    const bridge = inject()
    await bridge.exec({ type: 'mute' })
    const s = await bridge.exec({ type: 'setVolume', volume: 25 })
    expect(s).toMatchObject({ isMuted: false, volume: 25 })
  })

  it('pushes state events immediately on media events (no polling)', () => {
    const { video } = setupDom()
    const events: any[] = []
    window.addEventListener('__ytmd:state', (e) => events.push(JSON.parse((e as CustomEvent).detail)))
    inject()
    const before = events.length
    expect(before).toBeGreaterThan(0) // initial snapshot
    ;(document.getElementById('movie_player') as any).vol = 12
    video.dispatchEvent(new Event('volumechange'))
    expect(events.length).toBe(before + 1)
    expect(events.at(-1).volume).toBe(12)
    video.dispatchEvent(new Event('volumechange')) // nothing changed: no duplicate push
    expect(events.length).toBe(before + 1)
  })

  it('timeupdate pushes only the position ({t}); a full snapshot still goes out every 5 s', () => {
    const { video } = setupDom()
    let clock = 10_000
    const now = vi.spyOn(performance, 'now').mockImplementation(() => clock)
    try {
      const events: any[] = []
      window.addEventListener('__ytmd:state', (e) => events.push(JSON.parse((e as CustomEvent).detail)))
      inject()
      const start = events.length
      expect(events.at(-1)).toHaveProperty('title') // the initial full snapshot
      let position = 12.34
      Object.defineProperty(video, 'currentTime', { get: () => position, configurable: true })
      clock += 600
      video.dispatchEvent(new Event('timeupdate'))
      expect(events.slice(start)).toEqual([{ t: 12.3 }])
      clock += 100
      position = 13
      video.dispatchEvent(new Event('timeupdate')) // throttled
      expect(events.length).toBe(start + 1)
      clock += 500
      video.dispatchEvent(new Event('timeupdate'))
      expect(events.at(-1)).toEqual({ t: 13 })
      clock += 500
      video.dispatchEvent(new Event('timeupdate')) // same position: nothing sent
      expect(events.length).toBe(start + 2)
      clock += 5000
      position = 19
      video.dispatchEvent(new Event('timeupdate'))
      expect(events.at(-1)).toMatchObject({ currentTime: 19, title: expect.any(String) }) // the periodic full snapshot
    } finally {
      now.mockRestore()
    }
  })

  it('installs at document start, before <html> exists (the preload runs that early)', () => {
    const html = document.documentElement
    document.removeChild(html)
    try {
      expect(document.documentElement).toBeNull()
      expect(() => inject()).not.toThrow()
      expect((window as any).__ytmd).toBeTruthy()
    } finally {
      document.appendChild(html)
    }
  })

  it('reads like state from like-status and falls back to aria-pressed', () => {
    setupDom({ likeStatus: 'LIKE' })
    expect(inject().snapshot().likeState).toBe('LIKE')

    setupDom({ likeStatus: 'x' })
    document.querySelector('ytmusic-like-button-renderer')!.removeAttribute('like-status')
    document.querySelector('#button-shape-like button')!.setAttribute('aria-pressed', 'true')
    expect(inject().snapshot().likeState).toBe('LIKE')

    document.body.innerHTML = '<video></video>'
    expect(inject().snapshot().likeState).toBe('UNKNOWN')
  })

  it('like / dislike / next / previous click the real controls (with selector fallbacks)', async () => {
    setupDom()
    const clicks: string[] = []
    document.querySelector('#button-shape-like button')!.addEventListener('click', () => clicks.push('like'))
    document.querySelector('#button-shape-dislike button')!.addEventListener('click', () => clicks.push('dislike'))
    document.querySelector('.next-button')!.addEventListener('click', () => clicks.push('next'))
    document.querySelector('.previous-button')!.addEventListener('click', () => clicks.push('previous'))
    const bridge = inject()
    await bridge.exec({ type: 'like' })
    await bridge.exec({ type: 'dislike' })
    await bridge.exec({ type: 'next' })
    await bridge.exec({ type: 'previous' })
    expect(clicks).toEqual(['like', 'dislike', 'next', 'previous'])
  })

  it('next falls back to the player API when the button markup changed', async () => {
    const { player } = setupDom()
    document.querySelector('.next-button')!.remove()
    const nextVideo = vi.fn()
    ;(player as any).nextVideo = nextVideo
    await inject().exec({ type: 'next' })
    expect(nextVideo).toHaveBeenCalledOnce()
  })

  it('play / pause go through movie_player', async () => {
    const { player } = setupDom()
    const bridge = inject()
    await bridge.exec({ type: 'play' })
    expect((player as any).playVideo).toHaveBeenCalled()
    await bridge.exec({ type: 'pause' })
    expect((player as any).pauseVideo).toHaveBeenCalled()
  })

  it('still works (volume via slider fallback) when movie_player is missing', () => {
    setupDom({ player: false })
    ;(document.querySelector('#volume-slider') as any).value = 58
    const s = inject().snapshot()
    expect(s.volume).toBe(58)
    expect(s.title).toBe('Bar Title')
  })
})