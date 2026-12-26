import { app } from 'electron'
import type { PluginDefinition } from '../types'
import { FADE_SECONDS, SleepTimer } from './timer'
import type { SleepMode } from './timer'

const OPTIONS = [
  { value: '5', label: '5 minutes' },
  { value: '10', label: '10 minutes' },
  { value: '15', label: '15 minutes' },
  { value: '30', label: '30 minutes' },
  { value: '45', label: '45 minutes' },
  { value: '60', label: '1 hour' },
  { value: '90', label: '1.5 hours' },
  { value: '120', label: '2 hours' },
  { value: 'track', label: 'End of current track' },
  ...[2, 3, 5].map((n) => ({ value: `songs:${n}`, label: `Stop after ${n} songs` })),
  { value: 'custom', label: 'Custom (minutes below)' }
]

const AFTER = [
  { value: 'pause', label: 'Pause playback' },
  { value: 'minimize', label: 'Pause and minimize the window' },
  { value: 'quit', label: 'Pause and quit the app' }
]

export function toMode(value: string, customMinutes = 30): SleepMode {
  if (value === 'track') return { kind: 'end-of-track' }
  // 'songs:N' counts the current song as the first of N.
  if (value.startsWith('songs:')) return { kind: 'tracks', count: Number(value.slice(6)) }
  return { kind: 'minutes', minutes: value === 'custom' ? customMinutes : Number(value) }
}

function fmt(seconds: number): string {
  const s = Math.max(0, Math.ceil(seconds))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

export const sleepTimerPlugin: PluginDefinition = {
  id: 'sleep-timer',
  name: 'Sleep Timer',
  description: `Stop playback after a set time or at the end of the song. Volume fades out smoothly over the last ${FADE_SECONDS} seconds.`,
  defaultEnabled: true,
  defaults: { duration: '30', customMinutes: 45, afterAction: 'pause' },
  fields: [
    { type: 'select', key: 'duration', label: 'Duration', options: OPTIONS },
    { type: 'number', key: 'customMinutes', label: 'Custom minutes', description: 'Used when Duration is "Custom".', min: 1, max: 1440, step: 1 },
    { type: 'select', key: 'afterAction', label: 'When the timer ends', options: AFTER },
    { type: 'action', key: 'start', label: 'Start timer', actionId: 'start' },
    { type: 'action', key: 'cancel', label: 'Cancel timer', actionId: 'cancel' }
  ],

  start(ctx) {
    const { providers, store, windows } = ctx.services
    const provider = () => providers.active()

    const timer = new SleepTimer({
      now: () => Date.now(),
      getState: () => {
        const s = store.getState()
        return { videoId: s.videoId, duration: s.duration, currentTime: s.currentTime, volume: s.volume, isAd: s.isAd }
      },
      setVolume: (v) => provider().setVolume(v).catch(() => undefined),
      pause: () => provider().pause().catch(() => undefined),
      onFinish: () => {
        const after = String(ctx.settings.get().afterAction)
        if (after === 'quit') app.quit()
        else if (after === 'minimize') windows.mainWindow?.minimize()
      }
    })

    // The 250 ms tick only exists while a timer is running (it used to tick for the whole life of the app).
    let interval: NodeJS.Timeout | null = null
    timer.onChange((s) => {
      if (s.active && !interval) interval = setInterval(() => timer.tick(), 250)
      else if (!s.active && interval) {
        clearInterval(interval)
        interval = null
      }
      // Song counts show how many songs are left until the last one has a known time.
      const songs = s.mode?.kind === 'tracks' ? `${s.mode.count} ${s.mode.count === 1 ? 'song' : 'songs'}` : null
      if (!s.active) ctx.setStatus({})
      else
        ctx.setStatus({
          active: true,
          remaining: s.remainingSeconds === null ? (songs ?? 'waiting for track…') : fmt(s.remainingSeconds),
          fading: s.fading,
          mode: songs ?? (s.mode?.kind === 'end-of-track' ? 'End of track' : `${s.mode?.kind === 'minutes' ? s.mode.minutes : ''} min`)
        })
    })

    const startWith = (value: string): void => {
      timer.start(toMode(value, Number(ctx.settings.get().customMinutes)))
    }

    ctx.onAction((actionId) => {
      if (actionId === 'start') startWith(String(ctx.settings.get().duration))
      if (actionId === 'cancel') timer.cancel()
    })

    ctx.registerCommands([
      ...OPTIONS.map((o) => ({
        id: `sleep:start:${o.value}`,
        group: 'Sleep timer',
        title: `Sleep timer: ${o.label}`,
        keywords: 'stop pause timer fade sleep',
        run: () => startWith(o.value)
      })),
      { id: 'sleep:cancel', group: 'Sleep timer', title: 'Sleep timer: cancel', keywords: 'stop off', run: () => timer.cancel() }
    ])

    return () => {
      if (interval) clearInterval(interval)
      timer.cancel()
    }
  }
}
