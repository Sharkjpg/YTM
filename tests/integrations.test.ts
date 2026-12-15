import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { normalizeAccelerator, planHotkeys } from '../src/plugins/hotkeys/accelerators'
import { buildToast, shouldNotify } from '../src/plugins/notifications/toast'
import { buildLastfmBody, buildLastfmSessionBody, buildListenBrainzPayload, lastfmSignature } from '../src/plugins/scrobbler/services'
import { MIN_TRACK_SECONDS, ScrobbleTracker, scrobbleThreshold } from '../src/plugins/scrobbler/tracker'
import type { ScrobbleTrack } from '../src/plugins/scrobbler/tracker'
import { DiscordRpc, buildActivity } from '../src/plugins/discord/rpc'
import { BACKUP_APP, NEVER_EXPORT, buildBackup } from '../src/main/backup'
import type { PlayerState } from '../src/shared/types'

describe('global hotkey accelerators', () => {
  it('normalizes to a canonical form', () => {
    expect(normalizeAccelerator('ctrl + alt+space')).toBe('Ctrl+Alt+Space')
    expect(normalizeAccelerator('alt+ctrl+right')).toBe('Ctrl+Alt+Right')
    expect(normalizeAccelerator('CommandOrControl+Shift+m')).toBe('CommandOrControl+Shift+M')
    expect(normalizeAccelerator('win+f5')).toBe('Super+F5')
    expect(normalizeAccelerator('Ctrl+Alt++')).toBe('Ctrl+Alt+Plus')
    expect(normalizeAccelerator('ctrl+alt+/')).toBe('Ctrl+Alt+/')
  })

  it('requires a modifier (media and function keys excepted) and exactly one key', () => {
    for (const bad of ['', 'a', 'space', 'F25', 'Ctrl', 'Ctrl+Alt', 'Ctrl+A+B', 'Ctrl+Ctrl+A', 'Ctrl+CommandOrControl+A', 'Ctrl+Banana', 'Ctrl+F25', 'x'.repeat(80), 42, null, undefined]) {
      expect(normalizeAccelerator(bad), String(bad)).toBeNull()
    }
    expect(normalizeAccelerator('MediaPlayPause')).toBe('MediaPlayPause')
    expect(normalizeAccelerator('ctrl+f24')).toBe('Ctrl+F24')
    expect(normalizeAccelerator('F5')).toBe('F5')
    expect(normalizeAccelerator('f7')).toBe('F7')
  })

  it('plans registrations: skips empty, reports invalid and duplicated shortcuts', () => {
    const plan = planHotkeys(
      { playPause: 'Ctrl+Alt+Space', next: 'ctrl+alt+space', previous: 'oops', like: '', toggleMini: 'Ctrl+Alt+M' },
      ['playPause', 'next', 'previous', 'like', 'toggleMini', 'toggleWindow']
    )
    expect(plan.register).toEqual({ playPause: 'Ctrl+Alt+Space', toggleMini: 'Ctrl+Alt+M' })
    expect(Object.keys(plan.problems).sort()).toEqual(['next', 'previous'])
    expect(plan.problems.next).toContain('already used for playPause')
    expect(plan.problems.previous).toContain('not a valid shortcut')
  })
})

describe('track change notifications', () => {
  const song = { hasTrack: true, isAd: false, videoId: 'abc123XYZ_-', title: 'Song', artist: 'Artist', album: 'Album', isPlaying: true }
  const ctx = { whenFocused: false, windowFocused: false, lastVideoId: '' }

  it('notifies for a new playing song while unfocused', () => {
    expect(shouldNotify(song, ctx)).toBe(true)
  })

  it('stays quiet for repeats, ads, paused / missing tracks and a focused window', () => {
    expect(shouldNotify(song, { ...ctx, lastVideoId: song.videoId })).toBe(false)
    expect(shouldNotify({ ...song, isAd: true }, ctx)).toBe(false)
    expect(shouldNotify({ ...song, isPlaying: false }, ctx)).toBe(false)
    expect(shouldNotify({ ...song, hasTrack: false }, ctx)).toBe(false)
    expect(shouldNotify({ ...song, title: '  ' }, ctx)).toBe(false)
    expect(shouldNotify(song, { ...ctx, windowFocused: true })).toBe(false)
    expect(shouldNotify(song, { ...ctx, windowFocused: true, whenFocused: true })).toBe(true)
  })

  it('formats the toast safely', () => {
    expect(buildToast({ title: 'Song', artist: 'Artist', album: 'Album' })).toEqual({ title: 'Song', body: 'Artist • Album' })
    expect(buildToast({ title: '', artist: '', album: '' })).toEqual({ title: 'Now playing', body: '' })
    expect(buildToast({ title: 'a\u0000b\n c', artist: 'x'.repeat(500), album: '' }).body.length).toBe(80)
  })
})

describe('scrobble tracker', () => {
  const state = (over: Partial<PlayerState> = {}): PlayerState =>
    ({
      activeProvider: 'youtube-music',
      hasTrack: true,
      isAd: false,
      videoId: 'vid00000001',
      title: 'Song',
      artist: 'Artist',
      album: 'Album',
      artworkUrl: '',
      duration: 200,
      currentTime: 0,
      isPlaying: true,
      volume: 50,
      isMuted: false,
      likeState: 'INDIFFERENT',
      updatedAt: 0,
      ...over
    }) as PlayerState

  const harness = () => {
    const events: string[] = []
    const tracker = new ScrobbleTracker(
      {
        nowPlaying: (t: ScrobbleTrack) => events.push(`now:${t.title}`),
        scrobble: (t: ScrobbleTrack, at: number) => events.push(`scrobble:${t.title}@${at}`)
      },
      () => 1_000_000_000_000
    )
    /** Plays `seconds` of the song in 0.5 s steps starting at `from`. */
    const play = (seconds: number, from: number, over: Partial<PlayerState> = {}): number => {
      let t = from
      for (let i = 0; i <= seconds * 2; i++) {
        tracker.update(state({ currentTime: t, ...over }))
        t += 0.5
      }
      return t
    }
    return { events, tracker, play }
  }

  it('threshold is half the track, capped at 4 minutes', () => {
    expect(scrobbleThreshold(200)).toBe(100)
    expect(scrobbleThreshold(1000)).toBe(240)
  })

  it('announces now playing once, then scrobbles after half the song', () => {
    const { events, play } = harness()
    play(99, 0)
    expect(events).toEqual(['now:Song'])
    play(5, 99)
    expect(events).toEqual(['now:Song', 'scrobble:Song@1000000000'])
    play(30, 104)
    expect(events.filter((e) => e.startsWith('scrobble'))).toHaveLength(1) // only once per play
  })

  it('does not count paused time, seeking, or short tracks', () => {
    const { events, tracker, play } = harness()
    tracker.update(state({ currentTime: 0 }))
    for (let i = 0; i < 400; i++) tracker.update(state({ currentTime: 10, isPlaying: false })) // paused forever
    expect(events).toEqual(['now:Song'])
    tracker.update(state({ currentTime: 150 })) // a seek, not 140 s of listening
    tracker.update(state({ currentTime: 150.5 }))
    expect(events).toEqual(['now:Song'])
    const short = harness()
    short.play(40, 0, { duration: MIN_TRACK_SECONDS - 1 })
    expect(short.events).toEqual(['now:Song'])
    void play
  })

  it('a new song starts a fresh play; a loop of the same song scrobbles again', () => {
    const { events, play } = harness()
    play(105, 0)
    expect(events.filter((e) => e.startsWith('scrobble'))).toHaveLength(1)
    play(105, 0, { videoId: 'vid00000002', title: 'Other' })
    expect(events).toContain('now:Other')
    expect(events.filter((e) => e.startsWith('scrobble'))).toHaveLength(2)
    // the same song again from the start after being scrobbled
    play(105, 0, { videoId: 'vid00000002', title: 'Other' })
    expect(events.filter((e) => e.startsWith('scrobble'))).toHaveLength(3)
  })

  it('ignores ads and states without a track', () => {
    const { events, tracker } = harness()
    tracker.update(state({ isAd: true }))
    tracker.update(state({ hasTrack: false }))
    tracker.update(state({ title: '' }))
    expect(events).toEqual([])
  })
})

describe('scrobbling service payloads', () => {
  const track: ScrobbleTrack = { videoId: 'abc123XYZ_-', title: 'Song', artist: 'Artist', album: 'Album', duration: 200.4 }

  it('builds ListenBrainz now-playing (no timestamp) and single listens', () => {
    const playing = buildListenBrainzPayload('playing_now', track) as { listen_type: string; payload: Record<string, unknown>[] }
    expect(playing.listen_type).toBe('playing_now')
    expect('listened_at' in playing.payload[0]).toBe(false)
    const single = buildListenBrainzPayload('single', track, 1234567890) as { payload: { listened_at: number; track_metadata: Record<string, any> }[] }
    expect(single.payload[0].listened_at).toBe(1234567890)
    const meta = single.payload[0].track_metadata
    expect(meta.artist_name).toBe('Artist')
    expect(meta.track_name).toBe('Song')
    expect(meta.release_name).toBe('Album')
    expect(meta.additional_info.duration_ms).toBe(200400)
    expect(meta.additional_info.origin_url).toBe('https://music.youtube.com/watch?v=abc123XYZ_-')
  })

  it('cleans odd metadata and falls back for a missing artist', () => {
    const p = buildListenBrainzPayload('single', { ...track, artist: '', title: 'a\u0000b', album: '', duration: 0 }, 1) as { payload: { track_metadata: Record<string, any> }[] }
    const meta = p.payload[0].track_metadata
    expect(meta.artist_name).toBe('Unknown artist')
    expect(meta.track_name).toBe('a b')
    expect('release_name' in meta).toBe(false)
    expect('duration_ms' in meta.additional_info).toBe(false)
  })

  it('signs Last.fm requests: sorted name+value pairs plus the secret, format excluded', () => {
    const sig = lastfmSignature({ method: 'auth.getMobileSession', api_key: 'KEY', username: 'u', password: 'p', format: 'json' }, 'SECRET')
    const expected = createHash('md5').update('api_keyKEYmethodauth.getMobileSessionpasswordpusernameuSECRET').digest('hex')
    expect(sig).toBe(expected)
  })

  it('builds signed scrobble and now-playing bodies', () => {
    const auth = { apiKey: 'KEY', secret: 'SECRET', sessionKey: 'SK' }
    const scrobble = buildLastfmBody('track.scrobble', track, auth, 1700000000)
    expect(scrobble.get('method')).toBe('track.scrobble')
    expect(scrobble.get('timestamp')).toBe('1700000000')
    expect(scrobble.get('sk')).toBe('SK')
    expect(scrobble.get('duration')).toBe('200')
    expect(scrobble.get('format')).toBe('json')
    const verify: Record<string, string> = {}
    scrobble.forEach((v, k) => {
      if (k !== 'api_sig' && k !== 'format') verify[k] = v
    })
    expect(scrobble.get('api_sig')).toBe(lastfmSignature(verify, 'SECRET'))
    expect(buildLastfmBody('track.updateNowPlaying', track, auth).has('timestamp')).toBe(false)
    expect(buildLastfmSessionBody('KEY', 'SECRET', 'u', 'p').get('api_sig')).toMatch(/^[0-9a-f]{32}$/)
  })
})

describe('Discord "Listen on YouTube Music" button', () => {
  const playing = {
    hasTrack: true,
    isAd: false,
    isPlaying: true,
    title: 'Song',
    artist: 'Artist',
    album: 'Album',
    artworkUrl: '',
    duration: 200,
    currentTime: 10,
    videoId: 'abc123XYZ_-'
  } as PlayerState

  it('adds a validated button only when asked', () => {
    const on = buildActivity(playing, { showArt: false, showWhenPaused: false, showButton: true }, 1_000_000)!
    expect(on.buttons).toEqual([{ label: 'Listen on YouTube Music', url: 'https://music.youtube.com/watch?v=abc123XYZ_-' }])
    expect(buildActivity(playing, { showArt: false, showWhenPaused: false }, 1_000_000)!.buttons).toBeUndefined()
    expect(buildActivity({ ...playing, videoId: 'bad id!' }, { showArt: false, showWhenPaused: false, showButton: true }, 1_000_000)!.buttons).toBeUndefined()
  })
})

describe('Discord RPC status', () => {
  it.skipIf(process.platform === 'win32')('hopping across the IPC pipes reports "waiting" once instead of flickering', async () => {
    const { mkdtempSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const saved = process.env['XDG_RUNTIME_DIR']
    process.env['XDG_RUNTIME_DIR'] = mkdtempSync(join(tmpdir(), 'no-discord-')) // no discord-ipc-* sockets here
    const seen: string[] = []
    const rpc = new DiscordRpc('123456789012345678', (s) => seen.push(s))
    try {
      rpc.start()
      await new Promise((r) => setTimeout(r, 1500)) // a few 400 ms pipe hops
    } finally {
      rpc.stop()
      if (saved === undefined) delete process.env['XDG_RUNTIME_DIR']
      else process.env['XDG_RUNTIME_DIR'] = saved
    }
    expect(seen).toEqual(['connecting', 'waiting'])
  })
})

describe('backup keeps secrets out', () => {
  it('never exports scrobbling keys, tokens or the session', () => {
    expect(NEVER_EXPORT.scrobbler).toEqual(expect.arrayContaining(['listenbrainzToken', 'lastfmApiKey', 'lastfmSecret', 'lastfmPassword', 'lastfmSession', 'lastfmUser']))
    const backup = buildBackup(
      { mediaKeys: 'native', launchAtLogin: true, checkForUpdates: true, hardwareAcceleration: true, blockTelemetry: true },
      [
        {
          id: 'scrobbler',
          defaults: {},
          enabled: true,
          settings: { listenbrainzToken: 'TOKEN', lastfmSession: 'SK', lastfmApiKey: 'K', lastfmSecret: 'S', lastfmPassword: 'P', lastfmUser: 'me' }
        }
      ],
      new Date(0)
    )
    expect(backup.app).toBe(BACKUP_APP)
    expect(JSON.stringify(backup)).not.toMatch(/TOKEN|"SK"|"K"|"S"|"P"|"me"/)
  })
})
