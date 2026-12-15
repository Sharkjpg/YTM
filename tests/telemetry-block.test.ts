import { describe, expect, it, vi } from 'vitest'
import { TELEMETRY_FILTER_URLS, installTelemetryBlocker, isTelemetryUrl } from '../src/main/security/telemetry-block'

const TELEMETRY_URLS = [
  'https://music.youtube.com/youtubei/v1/log_event?alt=json',
  'https://www.youtube.com/youtubei/v1/log_event',
  'https://youtube.com/youtubei/v1/log_event/x',
  'https://www.youtube.com/api/stats/qoe?cpn=abc&event=streamingstats',
  'https://music.youtube.com/api/stats/delayplay?cpn=abc',
  'https://www.youtube.com/csi_204?v=3&s=youtube',
  'https://www.youtube.com/gen_204?a=b',
  'https://music.youtube.com/gen_204',
  'https://play.google.com/log?format=json&hasfast=true',
  'https://play.google.com/log/x',
  'https://www.google-analytics.com/g/collect?v=2',
  'https://analytics.google.com/g/collect',
  'https://www.googletagmanager.com/gtag/js?id=G-1',
  'https://stats.g.doubleclick.net/g/collect'
]

/**
 * Chromium's match-pattern semantics for webRequest filters (extensions URLPattern): the scheme is exact, `*.host` matches
 * the host and every subdomain, and the path pattern is a glob over the path plus the query string.
 */
function matchesPattern(pattern: string, raw: string): boolean {
  const m = /^(https?):\/\/([^/]+)(\/.*)$/.exec(pattern)
  if (!m) throw new Error(`not a match pattern: ${pattern}`)
  const [, scheme, host, path] = m
  const u = new URL(raw)
  if (u.protocol !== `${scheme}:`) return false
  const h = u.hostname
  const hostOk = host === '*' || (host.startsWith('*.') ? h === host.slice(2) || h.endsWith(host.slice(1)) : h === host)
  if (!hostOk) return false
  const glob = new RegExp('^' + path.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$')
  return glob.test(u.pathname + u.search)
}

describe('isTelemetryUrl', () => {
  it('blocks logging and analytics beacons', () => {
    for (const url of TELEMETRY_URLS) {
      expect(isTelemetryUrl(url), url).toBe(true)
    }
  })

  it('every URL the blocker cancels is covered by the webRequest filter, and the player traffic is not', () => {
    for (const url of TELEMETRY_URLS) expect(TELEMETRY_FILTER_URLS.some((p) => matchesPattern(p, url)), url).toBe(true)
    for (const url of [
      'https://music.youtube.com/youtubei/v1/player?prettyPrint=false',
      'https://music.youtube.com/youtubei/v1/browse',
      'https://music.youtube.com/api/stats/watchtime?ver=2',
      'https://music.youtube.com/',
      'https://music.youtube.com/s/player/abc/base.js',
      'https://play.google.com/store'
    ])
      expect(TELEMETRY_FILTER_URLS.some((p) => matchesPattern(p, url)), url).toBe(false)
  })

  it('never blocks what playback, history, likes and playlists depend on', () => {
    for (const url of [
      'https://music.youtube.com/api/stats/watchtime?ver=2&cpn=abc', // writes the watch history
      'https://music.youtube.com/api/stats/playback?ver=2&cpn=abc', // registers the play
      'https://music.youtube.com/youtubei/v1/player?prettyPrint=false',
      'https://music.youtube.com/youtubei/v1/next',
      'https://music.youtube.com/youtubei/v1/browse',
      'https://music.youtube.com/youtubei/v1/search',
      'https://music.youtube.com/youtubei/v1/like/like',
      'https://music.youtube.com/youtubei/v1/like/removelike',
      'https://music.youtube.com/youtubei/v1/browse/edit_playlist',
      'https://music.youtube.com/youtubei/v1/playlist/get_add_to_playlist',
      'https://music.youtube.com/youtubei/v1/feedback',
      'https://music.youtube.com/youtubei/v1/log_event_not_really', // a prefix must end at a path boundary
      'https://rr3---sn-abc.googlevideo.com/videoplayback?expire=1',
      'https://www.youtube.com/api/stats/ads?ver=2',
      'https://www.youtube.com/api/stats/atr?ver=2',
      'https://www.youtube.com/pagead/interaction/?ai=x',
      'https://jnn-pa.googleapis.com/$rpc/google.internal.waa.v1.Waa/Create',
      'https://accounts.google.com/ServiceLogin',
      'https://i.ytimg.com/vi/abc/hqdefault.jpg',
      'https://music.youtube.com/'
    ]) {
      expect(isTelemetryUrl(url), url).toBe(false)
    }
  })

  it('ignores non-https and unparseable input, and lookalike hosts', () => {
    expect(isTelemetryUrl('http://www.youtube.com/youtubei/v1/log_event')).toBe(false)
    expect(isTelemetryUrl('not a url')).toBe(false)
    expect(isTelemetryUrl('')).toBe(false)
    expect(isTelemetryUrl('https://evil-youtube.com/youtubei/v1/log_event')).toBe(false)
    expect(isTelemetryUrl('https://www.youtube.com.evil.example/youtubei/v1/log_event')).toBe(false)
  })
})

describe('installTelemetryBlocker', () => {
  type Listener = (d: { url: string }, cb: (r: { cancel?: boolean }) => void) => void

  function fakeSession() {
    let listener: Listener | null = null
    let filter: { urls: string[] } | null = null
    const onBeforeRequest = vi.fn((a: unknown, b?: unknown) => {
      if (a === null) {
        listener = null
        return
      }
      filter = a as { urls: string[] }
      listener = b as Listener
    })
    const ask = (url: string): { cancel?: boolean } => {
      let out: { cancel?: boolean } = {}
      listener?.({ url }, (r) => (out = r))
      return out
    }
    return { ses: { webRequest: { onBeforeRequest } } as never, ask, filter: () => filter, hasListener: () => listener !== null }
  }

  it('cancels telemetry only while enabled, and the switch applies to the very next request', () => {
    const t = fakeSession()
    let on = true
    const blocker = installTelemetryBlocker(t.ses, () => on)
    expect(t.ask('https://music.youtube.com/youtubei/v1/log_event')).toEqual({ cancel: true })
    expect(t.ask('https://music.youtube.com/api/stats/watchtime?x=1')).toEqual({})
    on = false
    expect(t.ask('https://music.youtube.com/youtubei/v1/log_event')).toEqual({})
    on = true
    expect(t.ask('https://www.google-analytics.com/g/collect')).toEqual({ cancel: true })
    expect(blocker.blocked()).toBe(2)
  })

  it('only subscribes to the hosts it can act on, and dispose removes the listener', () => {
    const t = fakeSession()
    const blocker = installTelemetryBlocker(t.ses, () => true)
    expect(t.filter()?.urls).toEqual(TELEMETRY_FILTER_URLS)
    expect(t.filter()?.urls.every((u) => u.startsWith('https://'))).toBe(true)
    blocker.dispose()
    expect(t.hasListener()).toBe(false)
  })
})
