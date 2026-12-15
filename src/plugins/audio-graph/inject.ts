/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * ONE Web Audio graph for the YouTube Music <video>, shared by the Equalizer, normalizer and fades
 * (an element can only ever have a single MediaElementSource, so they must not each build their own):
 *
 *   source -> unvolume -> bass shelf -> 10 peaking bands -> preamp -> normalizer -> makeup -> fade -> limiter -> volume -> destination
 *
 * YouTube Music applies its volume slider to the <video> element, i.e. before this graph. Left there, the normalizer
 * (a compressor) treats a lower slider like a quieter song and levels it back up: measured live, slider 30 -> 100 moved
 * the output by only ~2-3 dB. So `unvolume` cancels the element volume on the way in and `volume` re-applies it after
 * every dynamics stage: the compressor only ever levels the music, and the slider stays linear.
 *
 * Self-contained (serialized with toString, runs in the page's main world). The graph is only
 * created while audio is PLAYING and some processing would actually change the sound (a non-flat equalizer, bass or
 * preamp, normalizer, fades); "disabling" afterwards routes the source straight to the destination (an element source
 * can't be detached again), so the filters and compressors stop running until a feature is switched back on. Once built, the context is suspended a few seconds after pause and resumed on play, so a paused
 * player keeps no audio thread running.
 */
export function audioGraphBridge(): void {
  const w = window as any
  if (w.__ytmdAudio) return

  const FREQS = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000]

  type Eq = { enabled: boolean; gains: number[]; bassBoost: number; boost: number }
  type Dyn = { normalize: boolean; fadeSeconds: number }
  type Play = { rate: number; keepPitch: boolean; active: boolean }

  let eq: Eq = { enabled: false, gains: FREQS.map(() => 0), bassBoost: 0, boost: 100 }
  let dyn: Dyn = { normalize: false, fadeSeconds: 0 }
  let play: Play = { rate: 1, keepPitch: true, active: false }

  let ctx: AudioContext | null = null
  let sinkId = ''
  let fellBack = false
  let sinkLabel = ''
  let hooked: HTMLVideoElement | null = null
  let source: MediaElementAudioSourceNode | null = null
  let nodes: AudioNode[] = []
  let bands: BiquadFilterNode[] = []
  let bass: BiquadFilterNode | null = null
  let pre: GainNode | null = null
  let comp: DynamicsCompressorNode | null = null
  let makeup: GainNode | null = null
  let fade: GainNode | null = null
  let unvolume: GainNode | null = null
  let volume: GainNode | null = null
  let trackGain: GainNode | null = null
  let trackGainDb = 0
  let bypassed = false // source -> destination directly: nothing would change the sound, so nothing processes it
  let appliedSink = '' // the device id last handed to setSinkId (lets a play event notice a reset without enumerating)
  const sources: WeakMap<HTMLVideoElement, MediaElementAudioSourceNode> = new WeakMap()

  // ----------------------------------------------------------- output device
  /**
   * Once the <video> feeds a Web Audio graph its own setSinkId no longer matters: the AudioContext is what makes
   * sound, so both are pointed at the chosen device. Device ids can change after a profile reset, so fall back to the label.
   */
  const routeOutput = (): void => {
    if (!sinkId && !sinkLabel) return
    const video = document.querySelector('video') as any
    const md = navigator.mediaDevices
    // The page's own enumerateDevices is neutralised (see preload/inject/media-devices-patch.ts): use the saved real one.
    const enumerate: (() => Promise<MediaDeviceInfo[]>) | null = w.__ytmdEnumerateDevices || (md && md.enumerateDevices ? md.enumerateDevices.bind(md) : null)
    if (!enumerate) return
    enumerate()
      .then((list) => {
        const outs = list.filter((d) => d.kind === 'audiooutput')
        const hit = outs.find((d) => d.deviceId === sinkId) || (sinkLabel ? outs.find((d) => d.label === sinkLabel) : undefined)
        const apply = (id: string): void => {
          appliedSink = id
          if (video && video.setSinkId && video.sinkId !== id) void video.setSinkId(id).catch(() => undefined)
          const c = ctx as any
          if (c && c.setSinkId && c.sinkId !== id) void c.setSinkId(id).catch(() => undefined)
        }
        if (hit) {
          fellBack = false // the chosen device is back (or never left): use it
          apply(hit.deviceId)
        } else if (sinkId === 'default') {
          apply('default')
        } else if (outs.length > 0) {
          // The chosen device is gone (headphones / DAC unplugged): play on the system default and say so, once.
          apply('default')
          if (!fellBack) {
            fellBack = true
            window.dispatchEvent(new CustomEvent('__ytmd:action', { detail: 'sink-fallback' }))
          }
        }
      })
      .catch(() => undefined)
  }
  const onDeviceChange = (): void => routeOutput()

  // ------------------------------------------------------------------ graph
  const build = (video: HTMLVideoElement): boolean => {
    try {
      ctx = ctx || new AudioContext({ latencyHint: 'playback' })
      for (const n of nodes) {
        try {
          n.disconnect()
        } catch {
          /* already disconnected */
        }
      }
      source = sources.get(video) || ctx.createMediaElementSource(video)
      sources.set(video, source)
      try {
        source.disconnect()
      } catch {
        /* not connected yet */
      }

      bass = ctx.createBiquadFilter()
      bass.type = 'lowshelf'
      bass.frequency.value = 90

      bands = FREQS.map((f, i) => {
        const b = ctx!.createBiquadFilter()
        b.type = i === 0 ? 'lowshelf' : i === FREQS.length - 1 ? 'highshelf' : 'peaking'
        b.frequency.value = f
        b.Q.value = 1.1
        return b
      })

      pre = ctx.createGain()
      comp = ctx.createDynamicsCompressor()
      makeup = ctx.createGain()
      fade = ctx.createGain()
      const limiter = ctx.createDynamicsCompressor()
      limiter.threshold.value = -1
      limiter.knee.value = 0
      limiter.ratio.value = 20
      limiter.attack.value = 0.003
      limiter.release.value = 0.1
      unvolume = ctx.createGain()
      trackGain = ctx.createGain()
      volume = ctx.createGain()

      let tail: AudioNode = source
      for (const n of [unvolume, bass, ...bands, pre, trackGain, comp, makeup, fade, limiter, volume]) {
        tail.connect(n)
        tail = n
      }
      tail.connect(ctx.destination)
      nodes = [unvolume, bass, ...bands, pre, trackGain, comp, makeup, fade, limiter, volume]
      bypassed = false
      hooked = video
      applyVolume()
      routeOutput()
      return true
    } catch (err) {
      console.warn('[ytmd-audio] could not build audio graph', err)
      return false
    }
  }

  /**
   * Moves the element volume to the end of the graph (see the header). Set instantly, not ramped: the element's own
   * volume change is instant too, and the two must cancel exactly. At 0 / muted the input is left at unity (no
   * division by zero) and the output is silent.
   */
  const applyVolume = (): void => {
    if (!ctx || !unvolume || !volume || !hooked) return
    const v = hooked.muted ? 0 : Math.min(1, Math.max(0, Number(hooked.volume) || 0))
    const t = ctx.currentTime
    const audible = v > 0.0005
    unvolume.gain.cancelScheduledValues(t)
    volume.gain.cancelScheduledValues(t)
    unvolume.gain.setValueAtTime(audible ? 1 / v : 1, t)
    volume.gain.setValueAtTime(audible ? v : 0, t)
  }
  document.addEventListener('volumechange', (e) => e.target === hooked && applyVolume(), true)

  const applyEq = (): void => {
    if (!ctx || !pre || !bass) return
    const on = eq.enabled
    const t = ctx.currentTime
    bands.forEach((b, i) => b.gain.setTargetAtTime(on ? Number(eq.gains[i]) || 0 : 0, t, 0.02))
    bass.gain.setTargetAtTime(on ? Number(eq.bassBoost) || 0 : 0, t, 0.02)
    pre.gain.setTargetAtTime(on ? Math.max(0.1, Number(eq.boost) / 100 || 1) : 1, t, 0.02)
    if (ctx.state === 'suspended' && isPlaying()) void ctx.resume()
  }

  /**
   * Per-track loudness normalization, from the loudness YouTube itself measured for the track (the same data its own
   * "stable volume" uses): every track is brought to TARGET_LKFS, so a quiet recording and a loud modern master play at
   * about the same level without the pumping a compressor alone would need. Boosts are capped (the limiter catches the
   * peaks of a boosted quiet track); no data means no correction.
   */
  const TARGET_LKFS = -11 // Spotify's "Loud" level: loud modern masters come down a little, quiet ones come up
  const MAX_CUT_DB = -15
  const MAX_BOOST_DB = 6
  const readTrackLoudness = (): number | null => {
    try {
      const p = document.getElementById('movie_player') as any
      const r = p && typeof p.getPlayerResponse === 'function' ? p.getPlayerResponse() : null
      const ac = r && r.playerConfig && r.playerConfig.audioConfig
      if (!ac) return null
      if (ac.trackAbsoluteLoudnessLkfs !== undefined && Number.isFinite(Number(ac.trackAbsoluteLoudnessLkfs))) return Number(ac.trackAbsoluteLoudnessLkfs)
      // loudnessDb is relative to loudnessTargetLkfs (YouTube's reference, -7 LKFS when absent)
      if (ac.loudnessDb === undefined || !Number.isFinite(Number(ac.loudnessDb))) return null
      const ref = ac.loudnessTargetLkfs !== undefined && Number.isFinite(Number(ac.loudnessTargetLkfs)) ? Number(ac.loudnessTargetLkfs) : -7
      return Number(ac.loudnessDb) + ref
    } catch {
      return null
    }
  }
  const applyTrackGain = (): void => {
    const lkfs = dyn.normalize ? readTrackLoudness() : null
    trackGainDb = lkfs === null ? 0 : Math.min(MAX_BOOST_DB, Math.max(MAX_CUT_DB, TARGET_LKFS - lkfs))
    if (!ctx || !trackGain) return
    trackGain.gain.setTargetAtTime(10 ** (trackGainDb / 20), ctx.currentTime, 0.05)
  }
  // A track change swaps the source of the same <video>: its metadata events carry the new track's loudness.
  for (const name of ['loadedmetadata', 'durationchange', 'playing'])
    document.addEventListener(name, (e) => e.target instanceof HTMLVideoElement && dyn.normalize && applyTrackGain(), true)

  /**
   * Loudness normalizer = the per-track gain above (the actual leveling between songs) plus a gentle compressor that
   * only tames loud passages within a song. No make-up gain: an aggressive compressor with make-up (the old -26 dB, 4:1,
   * +4 dB) is an automatic level control of its own and undid the per-track gain, measured live. Off means ratio 1 and
   * unity gain, i.e. transparent.
   */
  const applyDyn = (): void => {
    if (!ctx || !comp || !makeup) return
    const t = ctx.currentTime
    const on = dyn.normalize
    comp.threshold.setTargetAtTime(on ? -16 : 0, t, 0.05)
    comp.knee.setTargetAtTime(on ? 10 : 0, t, 0.05)
    comp.ratio.setTargetAtTime(on ? 2.5 : 1, t, 0.05)
    comp.attack.setTargetAtTime(on ? 0.01 : 0.003, t, 0.05)
    comp.release.setTargetAtTime(on ? 0.3 : 0.25, t, 0.05)
    makeup.gain.setTargetAtTime(1, t, 0.1)
    applyTrackGain()
  }

  /** Smooth transitions: ramp the gain down over the last N seconds of a track and up over the first N. */
  const fadeTick = (): void => {
    if (!ctx || !fade || !hooked) return
    let g = 1
    const n = dyn.fadeSeconds
    const d = hooked.duration
    if (n > 0 && Number.isFinite(d) && d > n * 3 && !hooked.paused) {
      const t = hooked.currentTime
      g = Math.min(1, Math.max(0.0001, t / n), Math.max(0.0001, (d - t) / n))
      g = g * g // perceptual curve
    }
    fade.gain.setTargetAtTime(g, ctx.currentTime, 0.08)
  }

  /** Playback speed / pitch. YouTube resets these on every track change, so keep re-applying. */
  const applyPlay = (): void => {
    const v = document.querySelector('video') as any
    if (!v || !play.active) return
    const rate = Math.min(2, Math.max(0.5, play.rate))
    if (v.playbackRate !== rate) v.playbackRate = rate
    if (v.preservesPitch !== play.keepPitch) v.preservesPitch = play.keepPitch
  }

  const isPlaying = (): boolean => {
    const v = (hooked && hooked.isConnected ? hooked : document.querySelector('video')) as HTMLVideoElement | null
    return !!v && !v.paused && !v.ended
  }

  /** Flat equalizer + no bass + unity preamp changes nothing, so it does not justify a Web Audio graph. */
  const eqActive = (): boolean => eq.enabled && (eq.bassBoost !== 0 || eq.boost !== 100 || eq.gains.some((g) => g !== 0))
  const wanted = (): boolean => eqActive() || dyn.normalize || dyn.fadeSeconds > 0

  /**
   * Takes the processing chain out of (or back into) the path. The element volume then applies on its own (YouTube puts
   * it on the element), exactly as the unvolume/volume pair reproduces it inside the chain, so the level is unchanged.
   */
  const setBypass = (on: boolean): void => {
    if (!ctx || !source || !unvolume || !volume || on === bypassed) return
    try {
      source.disconnect()
      volume.disconnect()
      if (on) source.connect(ctx.destination)
      else {
        source.connect(unvolume)
        volume.connect(ctx.destination)
        applyVolume()
      }
      bypassed = on
    } catch (err) {
      console.warn('[ytmd-audio] could not reroute the audio graph', err)
    }
  }

  const ensure = (): void => {
    if (!wanted()) return setBypass(true)
    const video = document.querySelector('video') as HTMLVideoElement | null
    if (!video) return
    // Never build while paused: the graph is created by the first `play` that needs it (see onPlay below).
    if (video !== hooked && (video.paused || !build(video))) return
    setBypass(false)
    applyEq()
    applyDyn()
  }

  // Play/pause drive everything: build on the first play that needs the graph, resume it, and suspend it after a short
  // grace once paused. Media events do not bubble, so one capturing listener on the document sees every <video>.
  const SUSPEND_GRACE_MS = 10_000
  let suspendTimer: any = 0
  const onPlay = (): void => {
    if (suspendTimer) clearTimeout(suspendTimer)
    suspendTimer = 0
    ensure()
    if (ctx && ctx.state === 'suspended' && hooked) void ctx.resume()
    applyPlay()
    syncTimers()
    // A chosen output device that the player lost (a new element, a reset) is re-applied; devicechange covers plugging.
    if (sinkId || sinkLabel) {
      const v = document.querySelector('video') as any
      const c = ctx as any
      if ((v && v.setSinkId && v.sinkId !== appliedSink) || (c && c.setSinkId && c.sinkId !== appliedSink)) routeOutput()
    }
  }
  const onPause = (): void => {
    syncTimers()
    if (!ctx || suspendTimer) return
    suspendTimer = setTimeout(() => {
      suspendTimer = 0
      if (ctx && ctx.state === 'running' && !isPlaying()) void ctx.suspend().catch(() => undefined)
    }, SUSPEND_GRACE_MS)
  }
  for (const name of ['play', 'playing']) document.addEventListener(name, (e) => e.target instanceof HTMLVideoElement && onPlay(), true)
  for (const name of ['pause', 'ended', 'emptied']) document.addEventListener(name, (e) => e.target instanceof HTMLVideoElement && onPause(), true)

  // ------------------------------------------------------------------ timers (each runs only while its feature is in use)
  /**
   * Four permanent intervals used to run for everybody (120 ms fade, 700 ms speed, 2 s graph check, 5 s device check),
   * even with every feature off. Now each one exists only while it has work: fades while "smooth transitions" is on,
   * speed while a non-1x speed is set. The graph check became play events, and the device check is the `devicechange`
   * listener (only while an output device was chosen) plus a cheap sinkId comparison on play.
   */
  const timers: Record<string, any> = {}
  const run = (name: string, on: boolean, fn: () => void, ms: number): void => {
    if (on && !timers[name]) timers[name] = setInterval(fn, ms)
    else if (!on && timers[name]) {
      clearInterval(timers[name])
      timers[name] = 0
    }
  }
  let watchingDevices = false
  const syncTimers = (): void => {
    // Every timer also needs audio to be playing: a paused player has nothing to fade, re-speed or re-route.
    const playing = isPlaying()
    run('fade', playing && dyn.fadeSeconds > 0, fadeTick, 120)
    run('play', playing && play.active, applyPlay, 700)
    const chosen = !!(sinkId || sinkLabel)
    if (chosen && !watchingDevices) {
      watchingDevices = true
      try {
        (w.__ytmdDeviceListen || navigator.mediaDevices.addEventListener.bind(navigator.mediaDevices))('devicechange', onDeviceChange)
      } catch {
        /* no mediaDevices in this context */
      }
    } else if (!chosen && watchingDevices) {
      watchingDevices = false
      try {
        navigator.mediaDevices.removeEventListener('devicechange', onDeviceChange)
      } catch {
        /* ignore */
      }
    }
    if (dyn.fadeSeconds <= 0 && fade && ctx) fade.gain.setTargetAtTime(1, ctx.currentTime, 0.05) // fades off: back to unity
  }

  w.__ytmdAudio = {
    setEq(next: Eq): void {
      eq = {
        enabled: !!next.enabled,
        gains: FREQS.map((_, i) => Number(next.gains && next.gains[i]) || 0),
        bassBoost: Number(next.bassBoost) || 0,
        boost: Number(next.boost) || 100
      }
      ensure()
      applyEq()
      syncTimers()
    },
    setDynamics(next: Partial<Dyn>): void {
      dyn = {
        normalize: next.normalize === undefined ? dyn.normalize : !!next.normalize,
        fadeSeconds: next.fadeSeconds === undefined ? dyn.fadeSeconds : Math.min(12, Math.max(0, Number(next.fadeSeconds) || 0))
      }
      ensure()
      applyDyn()
      syncTimers()
    },
    setSink(id: string, label: string): void {
      const had = !!(sinkId || sinkLabel)
      sinkId = String(id || '')
      sinkLabel = String(label || '')
      if (had && !sinkId && !sinkLabel) {
        // No device chosen any more: hand the output back to the system default.
        fellBack = false
        appliedSink = ''
        const v = document.querySelector('video') as any
        const c = ctx as any
        if (v && v.setSinkId && v.sinkId) void v.setSinkId('').catch(() => undefined)
        if (c && c.setSinkId && c.sinkId) void c.setSinkId('').catch(() => undefined)
      }
      routeOutput()
      syncTimers()
    },
    setPlayback(next: Partial<Play>): void {
      play = {
        rate: next.rate === undefined ? play.rate : Math.min(2, Math.max(0.5, Number(next.rate) || 1)),
        keepPitch: next.keepPitch === undefined ? play.keepPitch : !!next.keepPitch,
        active: next.active === undefined ? play.active : !!next.active
      }
      if (!play.active) {
        const v = document.querySelector('video') as any
        if (v) {
          v.playbackRate = 1
          v.preservesPitch = true
        }
      }
      applyPlay()
      syncTimers()
    },
    status() {
      return { hooked: !!hooked, normalize: dyn.normalize, rate: play.rate, state: ctx ? ctx.state : 'none', eq: eq.enabled, trackGainDb }
    }
  }
}
