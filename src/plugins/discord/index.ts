import { clipboard } from 'electron'
import { openExternalSafe } from '../../main/security/external'
import type { PluginDefinition } from '../types'
import { CLIENT_ID, DEVELOPER_PORTAL_URL, parseApplicationId } from './app-id'
import { DiscordRpc, buildActivity } from './rpc'

export { CLIENT_ID }

export const discordPlugin: PluginDefinition = {
  id: 'discord',
  name: 'Discord Rich Presence',
  description:
    'Show what you are listening to on Discord (title, artist, cover, live progress). Needs your own free Discord Application ID (discord.com/developers/applications). Silent if Discord is not running.',
  defaultEnabled: false,
  deferStart: true,
  defaults: { clientId: '', showArt: true, showWhenPaused: false, showButton: true },
  fields: [
    { type: 'action', key: 'openPortal', label: 'Open Discord Developer Portal', actionId: 'open-portal', description: 'Opens discord.com/developers/applications in your browser. Press "New Application", name it (that name is what Discord shows as "Listening to …"), then copy its Application ID.' },
    { type: 'action', key: 'pasteId', label: 'Paste Application ID from Clipboard', actionId: 'paste-id', description: 'Reads the copied Application ID (or the application\'s portal address), checks it and connects.' },
    { type: 'text', key: 'clientId', label: 'Discord Application ID', placeholder: '18–20 digits', description: 'Create an application at discord.com/developers, then paste its Application ID here. The application name is what Discord shows as "Listening to …".' },
    { type: 'boolean', key: 'showArt', label: 'Show album art' },
    { type: 'boolean', key: 'showWhenPaused', label: 'Keep presence while paused' },
    { type: 'boolean', key: 'showButton', label: '"Listen on YouTube Music" button', description: 'Other Discord users can open the song. Discord does not show your own buttons to you.' }
  ],

  start(ctx) {
    const { store } = ctx.services
    let rpc: DiscordRpc | null = null
    let anchor = { at: 0, time: 0 }
    let timer: NodeJS.Timeout | null = null
    let noticeTimer: NodeJS.Timeout | null = null
    let state: { text: string; tone: 'ok' | 'warn' | 'error' | 'info' } = { text: 'Starting…', tone: 'info' }
    let notice: { text: string; tone: 'ok' | 'error' } | null = null

    const publish = (): void =>
      ctx.setStatus({
        state: state.text,
        tone: state.tone,
        ...(notice ? { notice: notice.text, noticeTone: notice.tone } : {})
      })
    const setState = (text: string, tone: 'ok' | 'warn' | 'error' | 'info'): void => {
      if (state.text === text && state.tone === tone) return
      state = { text, tone }
      publish()
    }
    /** Feedback for the last button press; fades by itself so an old message is never mistaken for the current state. */
    const setNotice = (text: string, tone: 'ok' | 'error'): void => {
      notice = { text, tone }
      if (noticeTimer) clearTimeout(noticeTimer)
      noticeTimer = setTimeout(() => {
        notice = null
        noticeTimer = null
        publish()
      }, 12_000)
      noticeTimer.unref()
      publish()
    }

    const refresh = (): void => {
      if (!rpc) return
      const { showArt, showWhenPaused, showButton } = ctx.settings.get()
      const s = store.getState()
      anchor = { at: Date.now(), time: s.currentTime }
      rpc.setActivity(buildActivity(s, { showArt: Boolean(showArt), showWhenPaused: Boolean(showWhenPaused), showButton: showButton !== false }, Date.now()))
    }

    const launch = (): void => {
      rpc?.stop()
      rpc = null
      const id = String(ctx.settings.get().clientId).trim()
      if (!CLIENT_ID.test(id)) {
        if (id) setState('Invalid Application ID (17 to 20 digits)', 'error')
        else setState('Enter your Discord Application ID, or paste it with the button above', 'warn')
        return
      }
      rpc = new DiscordRpc(id, (status) => {
        if (status === 'connected') setState('Connected to Discord', 'ok')
        else if (status === 'connecting') setState('Connecting…', 'info')
        else setState('Waiting for Discord (connects automatically when it opens)', 'warn')
      })
      rpc.start()
      refresh()
    }

    const unsubscribe = store.onChange(({ state, changed }) => {
      if (!rpc) return
      const meaningful = changed.some((k) => k === 'title' || k === 'artist' || k === 'album' || k === 'artworkUrl' || k === 'isPlaying' || k === 'hasTrack' || k === 'isAd')
      // A seek shows up as the position jumping away from where playback should be.
      const expected = anchor.time + (state.isPlaying ? (Date.now() - anchor.at) / 1000 : 0)
      const seeked = changed.includes('currentTime') && Math.abs(expected - state.currentTime) > 3
      if (meaningful || seeked) refresh()
    })
    // Keep the end timestamp honest if the track length arrives late.
    timer = setInterval(() => rpc && store.getState().isPlaying && refresh(), 60_000)

    ctx.settings.onChange((next, prev) => {
      if (next.clientId !== prev.clientId) launch()
      else refresh()
    })
    ctx.onAction(async (actionId) => {
      if (actionId === 'open-portal') {
        if (openExternalSafe(DEVELOPER_PORTAL_URL)) setNotice('Opened the Discord Developer Portal in your browser.', 'ok')
        else setNotice('Could not open the browser. Go to discord.com/developers/applications yourself.', 'error')
      } else if (actionId === 'paste-id') {
        let text = ''
        try {
          text = await clipboard.readText() // a promise in current Electron typings
        } catch {
          // handled as an empty clipboard below
        }
        const parsed = parseApplicationId(text)
        if (!parsed.ok) return setNotice(parsed.reason, 'error')
        if (parsed.id === String(ctx.settings.get().clientId).trim()) {
          setNotice('That Application ID is already set.', 'ok')
          return launch() // lets a stuck connection retry
        }
        setNotice(`Application ID ${parsed.id} saved. Connecting…`, 'ok')
        ctx.settings.set({ clientId: parsed.id }) // changes the id -> the settings listener reconnects
      }
    })

    launch()

    return () => {
      if (noticeTimer) clearTimeout(noticeTimer)
      unsubscribe()
      if (timer) clearInterval(timer)
      rpc?.setActivity(null)
      setTimeout(() => rpc?.stop(), 300).unref()
    }
  }
}
