import type { Session } from 'electron'

/**
 * Network-layer blocker for YouTube's logging / analytics beacons. Fire-and-forget requests only: nothing the player,
 * the watch history, likes or playlists depend on is on this list.
 *
 * Deliberately NOT blocked (each of these would break something the user can see):
 *  - /api/stats/watchtime and /api/stats/playback   -> they are what writes the watch history
 *  - /youtubei/v1/{player,next,browse,search,like,feedback,playlist,...} -> playback, library, likes, playlists
 *  - /api/stats/ads, /pagead/*, doubleclick ad serving -> ad flow; stalling it can hang playback of ad-supported tracks
 *  - jnn-pa.googleapis.com (attestation) and /api/stats/atr -> proof-of-origin tokens the player may need
 * Anything not matched here goes through untouched.
 */

/** Hosts that carry nothing but analytics (the whole host is blocked). */
const ANALYTICS_HOSTS = ['www.google-analytics.com', 'analytics.google.com', 'www.googletagmanager.com', 'stats.g.doubleclick.net']

/** Path prefixes on YouTube hosts that are pure logging beacons. */
const YOUTUBE_BEACON_PATHS = ['/youtubei/v1/log_event', '/api/stats/qoe', '/api/stats/delayplay', '/csi_204', '/gen_204']

const isYoutubeHost = (host: string): boolean => host === 'youtube.com' || host.endsWith('.youtube.com')

/** True when `raw` is one of the telemetry endpoints above. Anything unparseable is left alone. */
export function isTelemetryUrl(raw: string): boolean {
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    return false
  }
  if (u.protocol !== 'https:') return false
  const host = u.hostname.toLowerCase()
  if (ANALYTICS_HOSTS.includes(host)) return true
  // Google Play logging (client logs sent by Google-hosted pages).
  if (host === 'play.google.com' && (u.pathname === '/log' || u.pathname.startsWith('/log/'))) return true
  if (isYoutubeHost(host)) {
    // A prefix must end at a path boundary: /youtubei/v1/log_event_x is NOT the beacon.
    return YOUTUBE_BEACON_PATHS.some((p) => u.pathname === p || u.pathname.startsWith(p + '/'))
  }
  return false
}

/**
 * webRequest filter: only requests that may be one of the endpoints above ever reach the listener, so the player's own
 * traffic (API calls, images, the page) never waits on a JS callback. These are Chromium match patterns, whose path part
 * also matches the query string, so `/log_event*` covers `/log_event`, `/log_event?…` and `/log_event/…`;
 * `*.youtube.com` also matches youtube.com itself. isTelemetryUrl stays the precise check.
 */
export const TELEMETRY_FILTER_URLS = [
  ...['*.youtube.com', 'youtube.com'].flatMap((host) => YOUTUBE_BEACON_PATHS.map((path) => `https://${host}${path}*`)),
  'https://play.google.com/log*',
  ...ANALYTICS_HOSTS.map((host) => `https://${host}/*`)
]

export interface TelemetryBlocker {
  /** Requests cancelled since the blocker was installed. */
  blocked(): number
  /** Removes the listener. */
  dispose(): void
}

/**
 * Installs the blocker on `ses`. `isEnabled` is read on every request, so the Settings switch takes effect at once
 * (no restart, no re-install). A session has ONE onBeforeRequest listener: nothing else in the app uses it.
 */
export function installTelemetryBlocker(ses: Pick<Session, 'webRequest'>, isEnabled: () => boolean): TelemetryBlocker {
  let count = 0
  ses.webRequest.onBeforeRequest({ urls: TELEMETRY_FILTER_URLS }, (details, callback) => {
    if (isEnabled() && isTelemetryUrl(details.url)) {
      count++
      callback({ cancel: true })
      return
    }
    callback({})
  })
  return {
    blocked: () => count,
    dispose: () => ses.webRequest.onBeforeRequest(null)
  }
}
