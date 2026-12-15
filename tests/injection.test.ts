// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { audioGraphBridge } from '../src/plugins/audio-graph/inject'
import { ENHANCEMENTS_CSS } from '../src/plugins/enhancements/css'
import { playerBarBridge } from '../src/plugins/enhancements/inject'
import { describeAudioFormat } from '../src/shared/themes'

const PLAYER_BAR = `
  <ytmusic-player-bar>
    <div class="left-controls"><span class="time-info">0:00 / 3:00</span></div>
    <div class="right-controls"><div class="right-controls-buttons"><div class="repeat"></div></div></div>
  </ytmusic-player-bar>`

/** Runs the bridge exactly as production does: serialized with toString() and evaluated in the page. */
function inject(): void {
  new Function(`(${playerBarBridge.toString()})(${describeAudioFormat.toString()});`)()
}

describe('player-bar cluster mounts however slowly the page arrives', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    document.body.innerHTML = ''
    delete (window as unknown as Record<string, unknown>)['__ytmdBar']
  })
  afterEach(() => {
    ;(window as unknown as { __ytmdBar?: { destroy(): void } }).__ytmdBar?.destroy()
    vi.useRealTimers()
  })

  const cluster = (): Element | null => document.querySelector('.ytmd-bar-actions')

  it('mounts quick actions in the newer miniplayer without toggling the page on button clicks', () => {
    document.body.innerHTML = `<ytmusic-miniplayer><div class="ytMusicMiniPlayerLeftSection"></div><div class="ytMusicMiniPlayerRightSection"></div></ytmusic-miniplayer>`
    const toggle = vi.fn()
    document.querySelector('ytmusic-miniplayer')!.addEventListener('click', toggle)
    inject()
    expect(cluster()?.parentElement?.className).toBe('ytMusicMiniPlayerRightSection')
    cluster()!.querySelector('button')!.click()
    expect(toggle).not.toHaveBeenCalled()
    ;(cluster() as HTMLElement).click()
    expect(toggle).toHaveBeenCalledOnce()
  })

  it('stays removed after destroy even when a focus/navigation refresh was still pending', () => {
    document.body.innerHTML = PLAYER_BAR
    inject()
    vi.advanceTimersByTime(10)
    expect(document.querySelectorAll('.ytmd-bar-actions')).toHaveLength(1)
    window.dispatchEvent(new Event('focus')) // queues the delayed refreshes (50 ms / 600 ms)
    ;(window as unknown as { __ytmdBar: { destroy(): void } }).__ytmdBar.destroy()
    vi.advanceTimersByTime(5_000)
    expect(document.querySelector('.ytmd-bar-actions')).toBeNull()
    expect(document.querySelector('.ytmd-quality')).toBeNull()
  })

  it('re-enabling never leaves two clusters, even next to stale nodes an older instance left behind', () => {
    document.body.innerHTML = PLAYER_BAR
    // what an older build could leave in the bar: nodes whose bridge is gone
    document.querySelector('.right-controls-buttons')!.insertAdjacentHTML('afterbegin', '<div class="ytmd-bar-actions"><button class="ytmd-bar-btn"></button></div>')
    document.querySelector('.left-controls')!.insertAdjacentHTML('beforeend', '<span class="ytmd-quality"></span>')
    inject()
    vi.advanceTimersByTime(5_000)
    expect(document.querySelectorAll('.ytmd-bar-actions')).toHaveLength(1)
    expect(document.querySelectorAll('.ytmd-quality')).toHaveLength(1)
    // disable + enable cycle, with a focus refresh pending at the moment of disabling
    window.dispatchEvent(new Event('focus'))
    ;(window as unknown as { __ytmdBar: { destroy(): void } }).__ytmdBar.destroy()
    inject()
    vi.advanceTimersByTime(5_000)
    expect(document.querySelectorAll('.ytmd-bar-actions')).toHaveLength(1)
    expect(document.querySelectorAll('.ytmd-bar-btn')).toHaveLength(4)
  })

  it('mounts the moment the player bar appears (MutationObserver), not on the next timer tick', async () => {
    inject()
    expect(cluster()).toBeNull() // the page has not built its player bar yet
    document.body.insertAdjacentHTML('beforeend', PLAYER_BAR)
    await vi.advanceTimersByTimeAsync(100) // the observer's 60 ms debounce, far below the 1 s heartbeat
    expect(cluster()).not.toBeNull()
    expect(document.querySelector('.ytmd-quality')).not.toBeNull()
  })

  it('still mounts after a very slow load (the player bar arrives tens of seconds later)', async () => {
    inject()
    await vi.advanceTimersByTimeAsync(45_000) // retry loop has backed off to its cap by now
    expect(cluster()).toBeNull()
    document.body.insertAdjacentHTML('beforeend', PLAYER_BAR)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(cluster()).not.toBeNull()
  })

  it('re-mounts when YouTube Music replaces the whole player bar (single-page navigation)', async () => {
    document.body.innerHTML = PLAYER_BAR
    inject()
    await vi.advanceTimersByTimeAsync(2_000)
    expect(cluster()).not.toBeNull()
    document.body.innerHTML = '' // the page swaps the bar out ...
    await vi.advanceTimersByTimeAsync(100)
    document.body.innerHTML = PLAYER_BAR // ... and builds a fresh one
    document.dispatchEvent(new Event('yt-navigate-finish'))
    await vi.advanceTimersByTimeAsync(2_000)
    expect(document.querySelectorAll('.ytmd-bar-actions')).toHaveLength(1) // exactly one, not zero and not duplicated
  })

  it('re-checks when the tab becomes visible again', async () => {
    document.body.innerHTML = PLAYER_BAR
    inject()
    await vi.advanceTimersByTimeAsync(500)
    cluster()?.remove()
    document.dispatchEvent(new Event('visibilitychange'))
    await vi.advanceTimersByTimeAsync(500)
    expect(cluster()).not.toBeNull()
  })

  it('is safe to inject twice and cleans up completely on destroy', async () => {
    document.body.innerHTML = PLAYER_BAR
    inject()
    inject()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(document.querySelectorAll('.ytmd-bar-actions')).toHaveLength(1)
    ;(window as unknown as { __ytmdBar: { destroy(): void } }).__ytmdBar.destroy()
    expect(cluster()).toBeNull()
    document.body.insertAdjacentHTML('beforeend', '<div class="x"></div>')
    await vi.advanceTimersByTimeAsync(10_000)
    expect(cluster()).toBeNull() // observer and timers are gone: nothing mounts after destroy
  })
})

describe('player-bar surface gestures', () => {
  const BAR = `
    <div id="page"></div>
    <ytmusic-player-bar>
      <div class="left-controls"><span class="time-info">0:00 / 3:00</span><button class="next-button">next</button></div>
      <div class="middle-controls"><div class="thumbnail-image-wrapper"><img></div><div class="content-info-wrapper"><span class="title">Song</span></div></div>
      <div id="progress-bar"><div class="knob"></div></div>
      <div class="right-controls"><div class="right-controls-buttons"></div><div id="volume-slider"><div class="knob"></div></div></div>
    </ytmusic-player-bar>`
  let reached: string[]
  const spy = (e: Event): void => void reached.push(e.type)

  beforeEach(() => {
    vi.useFakeTimers()
    delete (window as unknown as Record<string, unknown>)['__ytmdBar']
    document.body.innerHTML = BAR
    reached = []
    // stands in for YouTube Music's own handlers on the bar and for the scrolling page behind it
    document.querySelector('ytmusic-player-bar')!.addEventListener('click', spy)
    inject()
  })
  afterEach(() => {
    ;(window as unknown as { __ytmdBar?: { destroy(): void } }).__ytmdBar?.destroy()
    vi.useRealTimers()
  })

  const click = (selector: string): boolean => document.querySelector(selector)!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, composed: true }))
  const wheel = (selector: string): boolean => document.querySelector(selector)!.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, composed: true, deltaY: 120 }))

  it('leaves blank clicks for the player bridge or native fallback', () => {
    click('.left-controls')
    click('.time-info')
    click('.middle-controls')
    click('ytmusic-player-bar')
    expect(reached).toEqual(['click', 'click', 'click', 'click'])
  })

  it('removes disabled add-on buttons and restores them without duplication', () => {
    const bridge = (window as any).__ytmdBar
    const buttons = () => Array.from(document.querySelectorAll('.ytmd-bar-btn'), b => b.getAttribute('title'))
    bridge.setConfig({ actions: ['sleep'] })
    expect(buttons()).toEqual(['Sleep timer'])
    bridge.setConfig({ actions: [] })
    expect(buttons()).toEqual([])
    bridge.setConfig({ actions: ['mini-player', 'sleep'] })
    expect(buttons()).toEqual(['Mini player', 'Sleep timer'])
  })

  it('leaves buttons, the title, artwork, the scrubber and volume working', () => {
    click('.next-button')
    click('.title')
    click('.thumbnail-image-wrapper img')
    click('#progress-bar .knob')
    click('#volume-slider .knob')
    expect(reached).toEqual(['click', 'click', 'click', 'click', 'click'])
  })

  it('does not touch clicks outside the bar', () => {
    document.getElementById('page')!.addEventListener('click', spy)
    click('#page')
    expect(reached).toEqual(['click'])
  })

  it('cancels wheel scrolling over blank space, but not over the volume slider or the page', () => {
    expect(wheel('.middle-controls')).toBe(false) // preventDefault was called: nothing scrolls behind the bar
    expect(wheel('#volume-slider .knob')).toBe(true)
    expect(wheel('#page')).toBe(true)
  })

  it('keeps its non-passive wheel listeners off the document (page scrolling never waits for them)', () => {
    ;(window as unknown as { __ytmdBar: { destroy(): void } }).__ytmdBar.destroy()
    const add = vi.spyOn(document, 'addEventListener')
    inject()
    expect(add.mock.calls.filter((c) => c[0] === 'wheel')).toEqual([])
    add.mockRestore()
    expect(wheel('.middle-controls')).toBe(false)
  })

  it('follows a player bar that YouTube Music replaced', async () => {
    const old = document.querySelector('ytmusic-player-bar')!
    const fresh = old.cloneNode(true) as Element
    fresh.querySelectorAll('.ytmd-bar-actions, .ytmd-quality').forEach((n) => n.remove())
    old.replaceWith(fresh)
    await vi.advanceTimersByTimeAsync(6_000) // the heartbeat re-mounts next to the new bar
    expect(wheel('.middle-controls')).toBe(false)
    expect(wheel('#page')).toBe(true)
  })

  it('is removed again on destroy', () => {
    ;(window as unknown as { __ytmdBar: { destroy(): void } }).__ytmdBar.destroy()
    click('.left-controls')
    expect(reached).toEqual(['click'])
    expect(wheel('.middle-controls')).toBe(true) // the bar's wheel listener went with it
  })
})

describe('audio output: remembered device, graceful fallback', () => {
  type Dev = { kind: string; deviceId: string; label: string }
  let devices: Dev[]
  let sunk: string[]
  let events: string[]
  const listeners: Record<string, () => void> = {}
  const onAction = ((e: CustomEvent) => events.push(String(e.detail))) as unknown as EventListener

  const flush = async (): Promise<void> => {
    await vi.advanceTimersByTimeAsync(10)
  }

  beforeEach(() => {
    vi.useFakeTimers()
    devices = [
      { kind: 'audiooutput', deviceId: 'default', label: 'Default' },
      { kind: 'audiooutput', deviceId: 'dac1', label: 'USB DAC' },
      { kind: 'audiooutput', deviceId: 'spk', label: 'Speakers' }
    ]
    sunk = []
    events = []
    delete (window as unknown as Record<string, unknown>)['__ytmdAudio']
    document.body.innerHTML = '<video></video>'
    const video = document.querySelector('video') as unknown as { sinkId: string; setSinkId(id: string): Promise<void> }
    video.sinkId = ''
    video.setSinkId = async (id: string) => {
      video.sinkId = id
      sunk.push(id)
    }
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        enumerateDevices: async () => devices,
        addEventListener: (name: string, fn: () => void) => void (listeners[name] = fn)
      }
    })
    window.addEventListener('__ytmd:action', onAction)
    new Function(`(${audioGraphBridge.toString()})();`)()
  })
  afterEach(() => {
    window.removeEventListener('__ytmd:action', onAction)
    vi.useRealTimers()
  })

  const audio = () => (window as unknown as { __ytmdAudio: { setSink(id: string, label: string): void } }).__ytmdAudio

  it('routes to the remembered device', async () => {
    audio().setSink('dac1', 'USB DAC')
    await flush()
    expect(sunk).toEqual(['dac1'])
    expect(events).toEqual([])
  })

  it('finds the device by label when the id changed (e.g. after a profile reset)', async () => {
    audio().setSink('old-id-that-no-longer-exists', 'USB DAC')
    await flush()
    expect(sunk).toEqual(['dac1'])
    expect(events).toEqual([])
  })

  it('falls back to the system default and reports it exactly once when the device is unplugged', async () => {
    audio().setSink('dac1', 'USB DAC')
    await flush()
    devices = devices.filter((d) => d.deviceId !== 'dac1') // unplugged
    listeners['devicechange']?.()
    await flush()
    expect(sunk).toEqual(['dac1', 'default'])
    expect(events).toEqual(['sink-fallback'])
    await vi.advanceTimersByTimeAsync(20_000) // the 5 s re-checks must not spam notifications
    expect(events).toEqual(['sink-fallback'])
  })

  it('switches back when the device returns, and notifies again if it leaves again', async () => {
    audio().setSink('dac1', 'USB DAC')
    await flush()
    const dac = devices.find((d) => d.deviceId === 'dac1')!
    devices = devices.filter((d) => d !== dac)
    listeners['devicechange']?.()
    await flush()
    devices = [...devices, dac] // plugged back in
    listeners['devicechange']?.()
    await flush()
    expect(sunk).toEqual(['dac1', 'default', 'dac1'])
    devices = devices.filter((d) => d !== dac)
    listeners['devicechange']?.()
    await flush()
    expect(events).toEqual(['sink-fallback', 'sink-fallback'])
  })

  it('hands the output back to the system default when the device choice is cleared (Sound add-on turned off)', async () => {
    audio().setSink('dac1', 'USB DAC')
    await flush()
    audio().setSink('', '')
    await flush()
    expect(sunk).toEqual(['dac1', ''])
  })

  it('re-checks the device by events, not by a 5 s poll', async () => {
    const video = document.querySelector('video')!
    Object.defineProperty(video, 'paused', { configurable: true, get: () => false })
    audio().setSink('dac1', 'USB DAC')
    video.dispatchEvent(new Event('play'))
    await flush()
    expect(vi.getTimerCount()).toBe(0)
    ;(video as unknown as { sinkId: string }).sinkId = '' // the player lost the device (e.g. a new media element)
    video.dispatchEvent(new Event('play'))
    await flush()
    expect(sunk).toEqual(['dac1', 'dac1'])
  })

  it('does nothing when no device was ever chosen, and never reports a fallback while the list is empty', async () => {
    audio().setSink('', '')
    await flush()
    expect(sunk).toEqual([])
    audio().setSink('dac1', 'USB DAC')
    devices = []
    await flush()
    expect(events).toEqual([])
  })
})

describe('volume popover', () => {
  const BAR = `
    <ytmusic-player-bar>
      <div class="left-controls"></div>
      <div class="right-controls"><div class="right-controls-buttons">
        <tp-yt-paper-icon-button class="volume"></tp-yt-paper-icon-button>
        <tp-yt-paper-slider id="volume-slider" class="volume-slider"></tp-yt-paper-slider>
        <div class="repeat"></div>
      </div></div>
    </ytmusic-player-bar>`
  let setVolume: ReturnType<typeof vi.fn>

  beforeEach(() => {
    vi.useFakeTimers()
    document.body.innerHTML = BAR
    delete (window as unknown as Record<string, unknown>)['__ytmdBar']
    setVolume = vi.fn()
    const player = document.createElement('div')
    player.id = 'movie_player'
    Object.assign(player, { getVolume: () => 40, isMuted: () => false, setVolume, unMute: vi.fn() })
    document.body.appendChild(player)
    inject()
  })
  afterEach(() => {
    ;(window as unknown as { __ytmdBar?: { destroy(): void } }).__ytmdBar?.destroy()
    vi.useRealTimers()
  })

  const button = (): HTMLElement => document.querySelector('tp-yt-paper-icon-button.volume') as HTMLElement
  const pop = (): HTMLElement | null => document.querySelector('.ytmd-volpop')
  const hover = (el: Element, related: Element | null = null): void => {
    el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, relatedTarget: related }))
  }

  it('hides the native inline slider and builds no card until the button is used', () => {
    expect((document.getElementById('volume-slider') as HTMLElement).style.display).toBe('none')
    expect(pop()).toBeNull()
  })

  it('opens above the speaker button on hover, on <body>, showing the current volume', () => {
    hover(button())
    expect(pop()?.parentElement).toBe(document.body)
    expect(pop()?.classList.contains('open')).toBe(true)
    expect((pop()?.querySelector('input') as HTMLInputElement).value).toBe('40')
  })

  it('stays open while the pointer travels from the button onto the card, and closes after a delay once it leaves', async () => {
    hover(button())
    hover(document.body, button()) // pointer leaves the button into the gap
    await vi.advanceTimersByTimeAsync(100)
    hover(pop()!.querySelector('input')!) // ...and lands on the card in time
    await vi.advanceTimersByTimeAsync(1_000)
    expect(pop()?.classList.contains('open')).toBe(true)
    hover(document.body) // leaves everything
    await vi.advanceTimersByTimeAsync(1_000)
    expect(pop()?.classList.contains('open')).toBe(false)
  })

  it('opens on keyboard focus and closes on Escape', () => {
    button().dispatchEvent(new FocusEvent('focusin', { bubbles: true }))
    expect(pop()?.classList.contains('open')).toBe(true)
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    expect(pop()?.classList.contains('open')).toBe(false)
  })

  it('the slider and the scroll wheel set the player volume; a click on the button is left alone (mute stays YouTube\'s)', () => {
    hover(button())
    const range = pop()!.querySelector('input') as HTMLInputElement
    range.value = '65'
    range.dispatchEvent(new Event('input', { bubbles: true }))
    expect(setVolume).toHaveBeenLastCalledWith(65)
    const wheel = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -100 })
    button().dispatchEvent(wheel)
    expect(setVolume).toHaveBeenLastCalledWith(45) // 40 + one 5% step
    expect(wheel.defaultPrevented).toBe(true)
    const click = new MouseEvent('click', { bubbles: true, cancelable: true })
    button().dispatchEvent(click)
    expect(click.defaultPrevented).toBe(false)
  })

  it('floats above everything and brings its own hover bridge', () => {
    const css = ENHANCEMENTS_CSS.replace(/\/\*[\s\S]*?\*\//g, '')
    expect(css).toMatch(/\.ytmd-volpop\s*\{[^}]*position:\s*fixed[^}]*z-index:\s*2147483000/)
    expect(css).toMatch(/\.ytmd-volpop::after\s*\{[^}]*top:\s*100%/)
  })

  it('destroy() removes the card and gives the native slider back', () => {
    hover(button())
    ;(window as unknown as { __ytmdBar: { destroy(): void } }).__ytmdBar.destroy()
    expect(pop()).toBeNull()
    expect((document.getElementById('volume-slider') as HTMLElement).style.display).toBe('')
  })
})