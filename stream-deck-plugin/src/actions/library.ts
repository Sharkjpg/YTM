import streamDeck, { SingletonAction, action } from '@elgato/streamdeck'
import type { DidReceiveSettingsEvent, KeyDownEvent, SendToPluginEvent, WillAppearEvent, WillDisappearEvent } from '@elgato/streamdeck'
import type { JsonValue } from '@elgato/utils'
import { ytm } from '../client'
import type { Extras } from '../client'
import { iconKey, playlistKey } from '../render'
import { PREFIX } from './transport'

/**
 * Keys for app features beyond transport: play a library playlist, equalizer preset, sleep timer, mini player.
 * Their state (is the EQ on? is the timer running?) comes from GET /extras, polled every few seconds, and only
 * while at least one of these keys is actually on a deck.
 */
class ExtrasWatcher {
  value: Extras = {}
  private users = new Set<string>()
  private timer: NodeJS.Timeout | null = null
  private listeners = new Set<() => void>()

  onChange(cb: () => void): void {
    this.listeners.add(cb)
  }

  join(id: string): void {
    this.users.add(id)
    this.sync()
  }

  leave(id: string): void {
    this.users.delete(id)
    this.sync()
  }

  set(next: Extras): void {
    this.value = next
    for (const cb of this.listeners) cb()
  }

  async poll(): Promise<void> {
    if (!ytm.connected) return
    const next = await ytm.get<Extras>('/extras')
    if (next) this.set(next)
  }

  private sync(): void {
    if (this.users.size > 0 && !this.timer) {
      this.timer = setInterval(() => void this.poll(), 4000)
      void this.poll()
    } else if (this.users.size === 0 && this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }
}

const extras = new ExtrasWatcher()
ytm.on('connection', () => void extras.poll())

type FeatureSettings = { preset?: string; minutes?: string; playlistId?: string; playlistTitle?: string }

/** Shared plumbing of the four "feature" keys. */
abstract class FeatureKey extends SingletonAction<FeatureSettings> {
  constructor() {
    super()
    extras.onChange(() => void this.repaint())
    ytm.on('connection', () => void this.repaint())
  }

  protected abstract image(settings: FeatureSettings): string
  protected abstract commandFor(settings: FeatureSettings): string | null

  protected settings = new Map<string, FeatureSettings>()
  /** The image each key shows now: an unchanged one is not sent to the Stream Deck app again (every poll repaints). */
  private shown = new Map<string, string>()

  override onWillAppear(ev: WillAppearEvent<FeatureSettings>): void {
    this.settings.set(ev.action.id, ev.payload.settings)
    this.shown.delete(ev.action.id)
    extras.join(ev.action.id)
    void this.repaint()
  }

  override onWillDisappear(ev: WillDisappearEvent<FeatureSettings>): void {
    this.settings.delete(ev.action.id)
    this.shown.delete(ev.action.id)
    extras.leave(ev.action.id)
  }

  override onDidReceiveSettings(ev: DidReceiveSettingsEvent<FeatureSettings>): void {
    this.settings.set(ev.action.id, ev.payload.settings)
    void this.repaint()
  }

  override async onKeyDown(ev: KeyDownEvent<FeatureSettings>): Promise<void> {
    const command = this.commandFor(ev.payload.settings)
    const next = command ? await ytm.command(command) : null
    if (!next) return void (await ev.action.showAlert())
    extras.set(next)
  }

  protected async repaint(): Promise<void> {
    for (const a of this.actions) {
      if (!a.isKey()) continue
      const image = this.image(this.settings.get(a.id) ?? {})
      if (this.shown.get(a.id) === image) continue
      this.shown.set(a.id, image)
      await a.setImage(image)
    }
  }
}

const PRESET_LABELS: Record<string, string> = {
  flat: 'Flat',
  'bass-boost': 'Bass boost',
  electronic: 'Electronic',
  'hip-hop': 'Hip-Hop',
  vocal: 'Vocal',
  'late-night': 'Late night',
  'treble-boost': 'Treble',
  rock: 'Rock',
  loudness: 'Loudness'
}
const PRESET_ID = /^[a-z0-9-]{1,30}$/

/** Equalizer preset: lit while this preset is active; pressing it again switches the equalizer off. */
@action({ UUID: `${PREFIX}.eq-preset` })
export class EqPresetAction extends FeatureKey {
  private preset = (s: FeatureSettings): string => (s.preset && PRESET_ID.test(s.preset) ? s.preset : 'bass-boost')

  protected image(s: FeatureSettings): string {
    const preset = this.preset(s)
    const eq = extras.value.eq
    const on = !!eq?.enabled && eq.preset === preset
    return iconKey({ icon: 'tune', active: on, label: PRESET_LABELS[preset] ?? 'EQ' })
  }

  protected commandFor(s: FeatureSettings): string | null {
    return `eq:toggle:${this.preset(s)}`
  }
}

const MINUTES = new Set(['5', '10', '15', '30', '45', '60', '90', '120', 'track'])

/** Sleep timer: starts the chosen duration, shows the countdown while it runs, press again to cancel. */
@action({ UUID: `${PREFIX}.sleep-timer` })
export class SleepTimerAction extends FeatureKey {
  private minutes = (s: FeatureSettings): string => (s.minutes && MINUTES.has(s.minutes) ? s.minutes : '30')

  constructor() {
    super()
    // The countdown changes every second inside the app, but the key only needs a refresh now and then.
    setInterval(() => {
      if (extras.value.sleep?.active) void this.repaint()
    }, 5000).unref()
  }

  protected image(s: FeatureSettings): string {
    const sleep = extras.value.sleep
    const m = this.minutes(s)
    const label = sleep?.active ? sleep.remaining || 'On' : m === 'track' ? 'End of song' : `${m} min`
    return iconKey({ icon: 'moon', active: !!sleep?.active, label })
  }

  protected commandFor(s: FeatureSettings): string | null {
    return `sleep:toggle:${this.minutes(s)}`
  }
}

/** Mini player on / off. */
@action({ UUID: `${PREFIX}.mini-player` })
export class MiniPlayerAction extends FeatureKey {
  protected image(): string {
    const on = !!extras.value.mini?.visible
    return iconKey({ icon: 'mini', active: on, label: on ? 'Mini on' : 'Mini player' })
  }

  protected commandFor(): string | null {
    return 'app:mini-player'
  }
}

/** Play one of the user's YouTube Music library playlists. The Property Inspector lists them live from the app. */
@action({ UUID: `${PREFIX}.playlist` })
export class PlaylistAction extends SingletonAction<FeatureSettings> {
  private titles = new Map<string, string>()
  private settings = new Map<string, FeatureSettings>()
  private shown = new Map<string, string>()

  override onWillAppear(ev: WillAppearEvent<FeatureSettings>): void {
    this.settings.set(ev.action.id, ev.payload.settings)
    this.shown.delete(ev.action.id)
    void this.repaint()
    if (ev.payload.settings.playlistId && this.titles.size === 0) void this.loadTitles().then(() => this.repaint())
  }

  override onWillDisappear(ev: WillDisappearEvent<FeatureSettings>): void {
    this.settings.delete(ev.action.id)
    this.shown.delete(ev.action.id)
  }

  override onDidReceiveSettings(ev: DidReceiveSettingsEvent<FeatureSettings>): void {
    this.settings.set(ev.action.id, ev.payload.settings)
    void this.repaint()
  }

  override async onKeyDown(ev: KeyDownEvent<FeatureSettings>): Promise<void> {
    const id = ev.payload.settings.playlistId
    if (!id) return void (await ev.action.showAlert())
    if (!(await ytm.post('/playlists/play', { id }))) await ev.action.showAlert()
  }

  /** Answers the dropdown in the Property Inspector (sdpi `datasource="getPlaylists"`). */
  override async onSendToPlugin(ev: SendToPluginEvent<JsonValue, FeatureSettings>): Promise<void> {
    const payload = ev.payload as { event?: string } | null
    if (payload?.event !== 'getPlaylists') return
    await this.loadTitles()
    const items = [...this.titles].map(([value, label]) => ({ value, label }))
    await streamDeck.ui.sendToPropertyInspector({ event: 'getPlaylists', items: items.length ? items : [{ value: '', label: ytm.connected ? 'No playlists found (sign in to YouTube Music)' : 'YTM Desktop is not connected' }] })
  }

  private async loadTitles(): Promise<void> {
    const res = await ytm.get<{ playlists?: { id: string; title: string }[] }>('/playlists')
    if (res?.playlists) this.titles = new Map(res.playlists.map((p) => [p.id, p.title]))
  }

  private async repaint(): Promise<void> {
    for (const a of this.actions) {
      if (!a.isKey()) continue
      const s = this.settings.get(a.id) ?? {}
      const title = (s.playlistId && this.titles.get(s.playlistId)) || s.playlistTitle || ''
      const image = playlistKey(title, !!s.playlistId)
      if (this.shown.get(a.id) === image) continue
      this.shown.set(a.id, image)
      await a.setImage(image)
    }
  }
}
