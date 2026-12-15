import { net } from 'electron'
import { join } from 'node:path'
import type { PluginDefinition } from '../types'
import { QUEUE_BATCH, ScrobbleQueue } from './queue'
import type { ScrobbleService } from './queue'
import {
  LASTFM_URL,
  LISTENBRAINZ_URL,
  buildLastfmBatchBody,
  buildLastfmBody,
  buildLastfmSessionBody,
  buildListenBrainzBatchPayload,
  buildListenBrainzPayload
} from './services'
import type { LastfmAuth, ListenType } from './services'
import { ScrobbleTracker } from './tracker'
import type { ScrobbleTrack } from './tracker'

export const scrobblerPlugin: PluginDefinition = {
  id: 'scrobbler',
  name: 'Scrobbling (Last.fm / ListenBrainz)',
  description:
    'Records what you listen to after half a track (or 4 minutes) and shows it as "now playing". Keys and tokens stay on this PC and are never included in settings backups. Track title and artist are sent to the service(s) you enable.',
  defaultEnabled: false,
  deferStart: true,
  defaults: {
    listenbrainzToken: '',
    lastfmApiKey: '',
    lastfmSecret: '',
    lastfmUser: '',
    lastfmPassword: '',
    lastfmSession: ''
  },
  fields: [
    { type: 'section', key: 'lb', label: 'ListenBrainz' },
    { type: 'text', key: 'listenbrainzToken', label: 'User token', secret: true, placeholder: 'from listenbrainz.org/settings', description: 'Leave empty to disable ListenBrainz.' },
    { type: 'section', key: 'lf', label: 'Last.fm' },
    { type: 'text', key: 'lastfmApiKey', label: 'API key', secret: true, description: 'Create a free API account at last.fm/api/account/create.' },
    { type: 'text', key: 'lastfmSecret', label: 'Shared secret', secret: true },
    { type: 'text', key: 'lastfmUser', label: 'Username' },
    { type: 'text', key: 'lastfmPassword', label: 'Password', secret: true, description: 'Only used once by "Connect", then erased. Not stored afterwards.' },
    { type: 'action', key: 'connect', label: 'Connect Last.fm', actionId: 'lastfm-connect' },
    { type: 'text', key: 'lastfmSession', label: 'Session key', secret: true, description: 'Filled in by Connect.' }
  ],

  start(ctx) {
    const { store } = ctx.services
    const failures = new Map<string, string>()
    // Scrobbles that failed (offline, service down) wait here and are retried; see queue.ts.
    const queue = new ScrobbleQueue(join(ctx.services.userDataPath, 'scrobble-queue.json'))
    const RETRY_MIN_MS = 60_000
    const RETRY_MAX_MS = 30 * 60_000
    let retryDelay = RETRY_MIN_MS
    let retryTimer: NodeJS.Timeout | null = null
    let stopped = false
    const flushing = new Set<ScrobbleService>()

    const refreshStatus = (): void => {
      const s = ctx.settings.get()
      const services = [String(s.listenbrainzToken).trim() ? 'ListenBrainz' : '', String(s.lastfmSession).trim() ? 'Last.fm' : ''].filter(Boolean)
      const errors = [...failures.values()]
      ctx.setStatus(
        errors.length
          ? { error: errors.join(' · ') }
          : { state: services.length ? `Scrobbling active (${services.join(', ')})` : 'Not configured' }
      )
    }

    /** 'ok', 'retry' (worth sending again later: offline, server trouble, rate limit, credentials) or 'drop' (rejected as is). */
    type Outcome = 'ok' | 'retry' | 'drop'
    const post = async (service: string, run: () => Promise<Response>): Promise<Outcome> => {
      let outcome: Outcome = 'ok'
      try {
        const res = await run()
        // 401/403 means the stored credentials are wrong or were revoked: say so plainly instead of "HTTP 403".
        if (res.status === 401 || res.status === 403) {
          outcome = 'retry'
          throw new Error('Auth error: check the token / session key')
        }
        if (!res.ok) {
          outcome = res.status === 429 || res.status >= 500 ? 'retry' : 'drop'
          throw new Error(`HTTP ${res.status}`)
        }
        failures.delete(service)
      } catch (err) {
        if (outcome === 'ok') outcome = 'retry' // no answer at all (offline, timeout)
        failures.set(service, `${service}: ${err instanceof Error ? err.message : 'failed'}`)
        ctx.log(`${service} request failed`, err instanceof Error ? err.message : err)
      }
      refreshStatus()
      return outcome
    }

    const scheduleRetry = (): void => {
      if (retryTimer || stopped || queue.size === 0) return
      retryTimer = setTimeout(() => {
        retryTimer = null
        retryDelay = Math.min(RETRY_MAX_MS, retryDelay * 2) // backs off until a request gets through again
        void flush('lastfm')
        void flush('listenbrainz')
      }, retryDelay)
      retryTimer.unref?.()
    }

    /** Sends the oldest queued scrobbles of one service, one batch at a time, while the service accepts them. */
    const flush = async (service: ScrobbleService): Promise<void> => {
      if (stopped || flushing.has(service)) return
      const batch = queue.take(service, QUEUE_BATCH)
      if (batch.length === 0) return
      let run: (() => Promise<Response>) | null = null
      if (service === 'lastfm') {
        const auth = lastfmAuth()
        if (auth)
          run = () =>
            net.fetch(LASTFM_URL, {
              method: 'POST',
              headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
              body: buildLastfmBatchBody(batch, auth).toString(),
              signal: AbortSignal.timeout(15_000)
            })
      } else {
        const token = String(ctx.settings.get().listenbrainzToken).trim()
        if (token)
          run = () =>
            net.fetch(LISTENBRAINZ_URL, {
              method: 'POST',
              headers: { Authorization: `Token ${token}`, 'Content-Type': 'application/json' },
              body: JSON.stringify(buildListenBrainzBatchPayload(batch)),
              signal: AbortSignal.timeout(15_000)
            })
      }
      if (!run) return // not configured (any more): kept until it is
      flushing.add(service)
      const outcome = await post(service === 'lastfm' ? 'Last.fm' : 'ListenBrainz', run)
      flushing.delete(service)
      if (outcome === 'retry') return scheduleRetry()
      queue.remove(batch) // delivered, or refused for good (retrying the same request cannot help)
      if (outcome === 'ok') {
        retryDelay = RETRY_MIN_MS
        if (queue.count(service) > 0) void flush(service)
      }
    }

    /** Back online (a request just went through): send what is waiting. */
    const delivered = (service: ScrobbleService, outcome: Outcome): void => {
      if (outcome !== 'ok') return
      retryDelay = RETRY_MIN_MS
      if (queue.count(service) > 0) void flush(service)
    }
    const enqueue = (service: ScrobbleService, track: ScrobbleTrack, startedAt: number): void => {
      queue.add({ service, track, startedAt })
      scheduleRetry()
    }

    const lastfmAuth = (): LastfmAuth | null => {
      const s = ctx.settings.get()
      const apiKey = String(s.lastfmApiKey).trim()
      const secret = String(s.lastfmSecret).trim()
      const sessionKey = String(s.lastfmSession).trim()
      return apiKey && secret && sessionKey ? { apiKey, secret, sessionKey } : null
    }

    const submitListenBrainz = async (type: ListenType, track: ScrobbleTrack, listenedAt?: number): Promise<void> => {
      const token = String(ctx.settings.get().listenbrainzToken).trim()
      if (!token) return
      const at = listenedAt ?? Math.floor(Date.now() / 1000)
      const outcome = await post('ListenBrainz', () =>
        net.fetch(LISTENBRAINZ_URL, {
          method: 'POST',
          headers: { Authorization: `Token ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(buildListenBrainzPayload(type, track, at)),
          signal: AbortSignal.timeout(10_000)
        })
      )
      if (type === 'single' && outcome === 'retry' && !stopped) enqueue('listenbrainz', track, at)
      else delivered('listenbrainz', outcome)
    }

    const submitLastfm = async (method: 'track.scrobble' | 'track.updateNowPlaying', track: ScrobbleTrack, startedAt?: number): Promise<void> => {
      const auth = lastfmAuth()
      if (!auth) return
      const at = startedAt ?? Math.floor(Date.now() / 1000)
      const outcome = await post('Last.fm', () =>
        net.fetch(LASTFM_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: buildLastfmBody(method, track, auth, at).toString(),
          signal: AbortSignal.timeout(10_000)
        })
      )
      if (method === 'track.scrobble' && outcome === 'retry' && !stopped) enqueue('lastfm', track, at)
      else delivered('lastfm', outcome)
    }

    const tracker = new ScrobbleTracker({
      nowPlaying(track) {
        void submitListenBrainz('playing_now', track)
        void submitLastfm('track.updateNowPlaying', track)
      },
      scrobble(track, startedAt) {
        void submitListenBrainz('single', track, startedAt)
        void submitLastfm('track.scrobble', track, startedAt)
      }
    })

    const unsubscribe = store.onChange(({ state }) => tracker.update(state))

    ctx.onAction(async (actionId) => {
      if (actionId !== 'lastfm-connect') return
      const s = ctx.settings.get()
      const apiKey = String(s.lastfmApiKey).trim()
      const secret = String(s.lastfmSecret).trim()
      const user = String(s.lastfmUser).trim()
      const password = String(s.lastfmPassword)
      if (!apiKey || !secret || !user || !password) {
        failures.set('Last.fm', 'Last.fm: fill in API key, secret, username and password first')
        return refreshStatus()
      }
      try {
        const res = await net.fetch(LASTFM_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: buildLastfmSessionBody(apiKey, secret, user, password).toString(),
          signal: AbortSignal.timeout(10_000)
        })
        const json = (await res.json()) as { session?: { key?: string }; message?: string }
        const key = json.session?.key
        if (!key) throw new Error(json.message ?? 'login failed')
        failures.delete('Last.fm')
        ctx.settings.set({ lastfmSession: key, lastfmPassword: '' }) // the password is never kept
        delivered('lastfm', 'ok') // a fresh session: send what waited for it
      } catch (err) {
        failures.set('Last.fm', `Last.fm: ${err instanceof Error ? err.message : 'login failed'}`)
        ctx.settings.set({ lastfmPassword: '' }) // a failed attempt does not keep the password either
      }
      refreshStatus()
    })

    ctx.settings.onChange(refreshStatus)
    refreshStatus()
    scheduleRetry() // scrobbles left over from the last session
    return () => {
      stopped = true
      if (retryTimer) clearTimeout(retryTimer)
      retryTimer = null
      unsubscribe()
    }
  }
}
