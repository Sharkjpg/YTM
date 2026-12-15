import { Notification, ipcMain } from 'electron'
import { execInPage, iife, whenYtmSettled } from '../../main/page-injector'
import { allowMediaLabelsFor, setMediaLabelsSticky } from '../../main/security/media-permission'
import { IPC } from '../../shared/constants'
import { parsePageAction } from '../enhancements/actions'
import { READ_AUDIO_OUTPUTS_SCRIPT, parseAudioOutputs } from '../../shared/palette'
import { audioGraphBridge } from '../audio-graph/inject'
import type { PluginDefinition, PluginSettings } from '../types'
import { FADE_MAX, SPEED_MAX, SPEED_MIN, buildDynamics, buildPlayback } from './config'

const SPEEDS = [0.75, 1, 1.25, 1.5, 2]

export const soundPlugin: PluginDefinition = {
  id: 'sound',
  name: 'Sound & Playback',
  description:
    'Loudness normalizer / compressor, smooth fades between tracks, and playback speed with optional pitch change. Works through the same Web Audio graph as the Equalizer.',
  defaultEnabled: true,
  defaults: { normalize: false, fadeSeconds: 0, speed: 1, keepPitch: true, outputDevice: '', outputLabel: '' },
  fields: [
    {
      type: 'boolean',
      key: 'normalize',
      label: 'Loudness normalizer',
      description: "Plays every song at the same loudness (from YouTube's own loudness data for each track) and gently evens out loud and quiet passages. Your volume slider is unaffected."
    },
    {
      type: 'range',
      key: 'fadeSeconds',
      label: 'Smooth transitions',
      description: 'Fade out the end and fade in the start of every song (0 = off). A true overlapping crossfade is not possible on a single player.',
      min: 0,
      max: FADE_MAX,
      step: 1,
      unit: ' s'
    },
    { type: 'range', key: 'speed', label: 'Playback speed', min: SPEED_MIN, max: SPEED_MAX, step: 0.05, unit: 'x' },
    { type: 'boolean', key: 'keepPitch', label: 'Keep original pitch', description: 'Off = pitch follows the speed (slower is deeper, faster is higher).' }
  ],

  start(ctx) {
    const { windows } = ctx.services

    const push = (): void => {
      const wc = windows.ytmContents()
      if (!wc || wc.isDestroyed()) return
      const s = ctx.settings.get()
      execInPage(
        wc,
        `${iife(audioGraphBridge)} window.__ytmdAudio.setDynamics(${JSON.stringify(buildDynamics(s))}); window.__ytmdAudio.setPlayback(${JSON.stringify(buildPlayback(s))});`
      )
    }

    // Remembered audio output (chosen from the palette): re-applied after every page load.
    const pushSink = (): void => {
      const wc = windows.ytmContents()
      if (!wc || wc.isDestroyed()) return
      const s = ctx.settings.get()
      const id = String(s.outputDevice ?? '')
      if (!id && !s.outputLabel) return
      execInPage(wc, `${iife(audioGraphBridge)} window.__ytmdAudio.setSink(${JSON.stringify(id)}, ${JSON.stringify(String(s.outputLabel ?? ''))});`)
    }

    // A chosen output device is matched by name after device changes, so label access stays on only while one is chosen.
    const syncLabels = (): void => {
      const s = ctx.settings.get()
      setMediaLabelsSticky(!!(s.outputDevice || s.outputLabel))
    }
    syncLabels()
    const stopReady = whenYtmSettled(windows, () => {
      syncLabels()
      push()
      pushSink()
    })
    ctx.settings.onChange((next, prev) => {
      syncLabels()
      push()
      if (next.outputDevice !== prev.outputDevice) pushSink()
    })

    // The page reports (through the whitelisted action channel) that the chosen output vanished and it fell back to the default.
    const onAction = (event: Electron.IpcMainEvent, value: unknown): void => {
      const wc = windows.ytmContents()
      if (!wc || event.sender !== wc || event.senderFrame !== wc.mainFrame || parsePageAction(value) !== 'sink-fallback') return
      if (!Notification.isSupported()) return
      const name = String(ctx.settings.get().outputLabel ?? '').replace(/[\u0000-\u001f]/g, ' ').slice(0, 80)
      new Notification({
        title: 'Audio device unavailable',
        body: `${name ? `“${name}”` : 'The selected audio device'} was disconnected. Playing on the system default instead; it switches back when the device returns.`,
        silent: true
      }).show()
    }
    ipcMain.on(IPC.ytmAction, onAction)

    // One palette entry per audio output. Listing devices is the only thing that makes Chromium enumerate hardware (and
    // start its capture services), so it never happens at startup: the list is read the first time the palette opens, kept
    // (names included) and only re-read when it is older than DEVICE_CACHE_MS or the system reports a device change.
    const DEVICE_CACHE_MS = 5 * 60_000
    let deviceCommands: (() => void) | null = null
    let listedAt = 0
    let cached: { id: string; label: string }[] = []
    const registerDevices = (): void => {
      const current = String(ctx.settings.get().outputDevice ?? '')
      deviceCommands?.()
      deviceCommands = ctx.services.commands.register(
        cached.map((d, i) => ({
          id: `audio:output:${i}`,
          group: 'Audio output',
          title: `Audio output: ${d.label}${d.id === current ? '  ✓' : ''}`,
          keywords: 'speakers headphones device sound switch cast bluetooth',
          run: () => set({ outputDevice: d.id, outputLabel: d.label })
        }))
      )
    }
    const stopRefresh = ctx.services.commands.onBeforeList(async () => {
      if (cached.length > 0 && Date.now() - listedAt < DEVICE_CACHE_MS) return registerDevices() // fresh enough: no enumeration
      const wc = windows.ytmContents()
      if (!wc || wc.isDestroyed() || wc.isLoading()) return
      allowMediaLabelsFor(10_000) // label access is open only for this one explicit listing
      const devices = parseAudioOutputs(await wc.executeJavaScript(READ_AUDIO_OUTPUTS_SCRIPT, true).catch(() => '[]'))
      if (devices.length > 0) {
        cached = devices
        listedAt = Date.now()
      }
      registerDevices()
    })

    const set = (patch: PluginSettings): void => ctx.settings.set(patch)
    ctx.registerCommands([
      { id: 'sound:normalize', group: 'Sound', title: 'Sound: toggle loudness normalizer', keywords: 'volume leveling compressor', run: () => set({ normalize: ctx.settings.get().normalize !== true }) },
      ...SPEEDS.map((x) => ({
        id: `sound:speed:${x}`,
        group: 'Sound',
        title: `Playback speed: ${x}x`,
        keywords: 'rate tempo pitch',
        run: () => set({ speed: x })
      }))
    ])

    return () => {
      stopReady()
      stopRefresh()
      setMediaLabelsSticky(false)
      ipcMain.removeListener(IPC.ytmAction, onAction)
      deviceCommands?.()
      const wc = windows.ytmContents()
      if (wc && !wc.isDestroyed()) {
        execInPage(
          wc,
          "window.__ytmdAudio && (window.__ytmdAudio.setDynamics({ normalize: false, fadeSeconds: 0 }), window.__ytmdAudio.setPlayback({ rate: 1, active: false }), window.__ytmdAudio.setSink('', ''));"
        )
      }
    }
  }
}
