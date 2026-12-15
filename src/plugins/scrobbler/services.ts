import { createHash } from 'node:crypto'
import type { ScrobbleTrack } from './tracker'

export const LISTENBRAINZ_URL = 'https://api.listenbrainz.org/1/submit-listens'
export const LASTFM_URL = 'https://ws.audioscrobbler.com/2.0/'

const text = (s: string, max = 250): string => s.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max)

// ---------------------------------------------------------------- ListenBrainz
export type ListenType = 'playing_now' | 'single'

/** Body for POST /1/submit-listens. `playing_now` carries no timestamp, `single` needs `listened_at`. */
export function buildListenBrainzPayload(type: ListenType, track: ScrobbleTrack, listenedAt?: number): Record<string, unknown> {
  const metadata: Record<string, unknown> = {
    artist_name: text(track.artist) || 'Unknown artist',
    track_name: text(track.title),
    ...(track.album ? { release_name: text(track.album) } : {}),
    additional_info: {
      media_player: 'YTM Desktop',
      submission_client: 'YTM Desktop',
      music_service: 'music.youtube.com',
      origin_url: `https://music.youtube.com/watch?v=${track.videoId}`,
      ...(track.duration > 0 ? { duration_ms: Math.round(track.duration * 1000) } : {})
    }
  }
  const listen: Record<string, unknown> = { track_metadata: metadata }
  if (type === 'single') listen.listened_at = listenedAt ?? Math.floor(Date.now() / 1000)
  return { listen_type: type, payload: [listen] }
}

/** Several listens in one request (a retried backlog): `import` with each listen's own timestamp; one listen stays `single`. */
export function buildListenBrainzBatchPayload(items: readonly { track: ScrobbleTrack; startedAt: number }[]): Record<string, unknown> {
  const payload = items.map(({ track, startedAt }) => (buildListenBrainzPayload('single', track, startedAt).payload as unknown[])[0])
  return { listen_type: items.length === 1 ? 'single' : 'import', payload }
}

// --------------------------------------------------------------------- Last.fm
/** Last.fm request signature: md5 of every parameter (sorted, excluding `format`) as name+value, plus the secret. */
export function lastfmSignature(params: Record<string, string>, secret: string): string {
  const base = Object.keys(params)
    .filter((k) => k !== 'format' && k !== 'callback')
    .sort()
    .map((k) => `${k}${params[k]}`)
    .join('')
  return createHash('md5').update(base + secret, 'utf8').digest('hex')
}

export interface LastfmAuth {
  apiKey: string
  secret: string
  sessionKey: string
}

/** Form body for `track.scrobble` / `track.updateNowPlaying`. */
export function buildLastfmBody(method: 'track.scrobble' | 'track.updateNowPlaying', track: ScrobbleTrack, auth: LastfmAuth, startedAt?: number): URLSearchParams {
  const params: Record<string, string> = {
    method,
    api_key: auth.apiKey,
    sk: auth.sessionKey,
    artist: text(track.artist) || 'Unknown artist',
    track: text(track.title)
  }
  if (track.album) params.album = text(track.album)
  if (track.duration > 0) params.duration = String(Math.round(track.duration))
  if (method === 'track.scrobble') params.timestamp = String(startedAt ?? Math.floor(Date.now() / 1000))
  const body = new URLSearchParams({ ...params, api_sig: lastfmSignature(params, auth.secret) })
  body.set('format', 'json')
  return body
}

/** Form body for one `track.scrobble` request carrying up to 50 scrobbles (Last.fm's array notation: artist[0], ...). */
export function buildLastfmBatchBody(items: readonly { track: ScrobbleTrack; startedAt: number }[], auth: LastfmAuth): URLSearchParams {
  const params: Record<string, string> = { method: 'track.scrobble', api_key: auth.apiKey, sk: auth.sessionKey }
  items.slice(0, 50).forEach(({ track, startedAt }, i) => {
    params[`artist[${i}]`] = text(track.artist) || 'Unknown artist'
    params[`track[${i}]`] = text(track.title)
    params[`timestamp[${i}]`] = String(startedAt)
    if (track.album) params[`album[${i}]`] = text(track.album)
    if (track.duration > 0) params[`duration[${i}]`] = String(Math.round(track.duration))
  })
  const body = new URLSearchParams({ ...params, api_sig: lastfmSignature(params, auth.secret) })
  body.set('format', 'json')
  return body
}

/** Form body for `auth.getMobileSession` (username + password, exchanged once for a session key). */
export function buildLastfmSessionBody(apiKey: string, secret: string, username: string, password: string): URLSearchParams {
  const params = { method: 'auth.getMobileSession', api_key: apiKey, username, password }
  const body = new URLSearchParams({ ...params, api_sig: lastfmSignature(params, secret) })
  body.set('format', 'json')
  return body
}
