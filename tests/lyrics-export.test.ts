/** Purpose: cover "Copy lyrics": the LRC serializer and the palette command that writes the clipboard. */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { setLyrics } from '../src/main/lyrics-state'
import { lyricsPlugin } from '../src/plugins/lyrics'
import { parseLrc, plainToLines, toLrc, trackKey } from '../src/plugins/lyrics/lrc'
import type { PluginContext } from '../src/plugins/types'
import type { LyricsPayload } from '../src/shared/types'

// Electron is replaced so the clipboard and the notification can be observed.
const h = vi.hoisted(() => ({ write: vi.fn(), notify: vi.fn() }))
vi.mock('electron', () => ({
  app: {},
  net: {},
  ipcMain: { on: vi.fn(), removeListener: vi.fn() },
  clipboard: { writeText: h.write },
  Notification: Object.assign(vi.fn(function () { return { show: h.notify } }), { isSupported: () => true })
}))

// The playing track the fake store reports; its metadata determines which lyrics key counts as current.
const song = { hasTrack: true, isAd: false, videoId: 'video-000001', title: 'Song', artist: 'Artist', album: 'Album' }
const key = trackKey(song.artist, song.title, song.album)
// The plugin creates its lyrics cache on start, so it gets a throwaway directory.
const dir = mkdtempSync(join(tmpdir(), 'ytmd-export-'))

/** Starts the plugin on `song`, publishes `payload` as the loaded lyrics and runs the palette command. */
async function copy(payload: Partial<LyricsPayload>): Promise<void> {
  const commands: { id: string; run(): void }[] = []
  const windows = { ytmContents: () => null, broadcast: vi.fn(), setLyricsMode: vi.fn(), closeLyrics: vi.fn() }
  const store = { getState: () => song, onChange: () => () => undefined }
  const dispose = await lyricsPlugin.start({
    services: { windows, store, userDataPath: dir },
    settings: { get: () => ({ pageUi: false }), set: vi.fn(), onChange: vi.fn() },
    registerCommands: (c: typeof commands) => void commands.push(...c),
    onAction: vi.fn()
  } as unknown as PluginContext)
  setLyrics({ status: 'synced', source: 'lrclib', key, title: '', artist: '', lines: [], ...payload }, windows as never)
  commands.find((c) => c.id === 'lyrics:copy')!.run()
  // Stop the plugin so its pending lookup timer never fires.
  await (dispose as () => Promise<void>)()
}
// Serializer checks: the LRC output must keep timestamps and text intact.
describe('toLrc', () => {
  it('round-trips through parseLrc, including empty lines and minutes past 59', () => {
    const lines = [{ time: 1.5, text: 'one' }, { time: 12.34, text: '' }, { time: 3723.45, text: 'late' }]
    expect(toLrc(lines).split('\n')[2]).toBe('[62:03.45]late')
    expect(parseLrc(toLrc(lines))).toEqual(lines)
  })

  // Rounding to hundredths must roll over into minutes rather than print 60 seconds.
  it('carries 59.999 s into the minute', () => expect(toLrc([{ time: 59.999, text: 'x' }])).toBe('[01:00.00]x'))
})
// End-to-end through the palette command, observing the mocked clipboard and notification.
describe('copy lyrics command', () => {
  beforeEach(() => vi.clearAllMocks())

  // Timed lyrics get LRC stamps; untimed ones are bare text, keeping the blank line between verses.
  it.each<[string, Partial<LyricsPayload>, string]>([
    ['synced as LRC', { lines: [{ time: 2, text: 'hi' }] }, '[00:02.00]hi'],
    ['plain without stamps', { status: 'plain', lines: plainToLines('a\n\nb') }, 'a\n\nb']
  ])('copies %s', async (_name, payload, text) => {
    await copy(payload)
    expect(h.write).toHaveBeenCalledWith(text)
  })

  // With nothing usable for this song, the clipboard stays untouched and the user is notified once.
  it.each<[string, Partial<LyricsPayload>]>([
    ['no lyrics', { status: 'none' }],
    ['loading', { status: 'loading', key: '' }],
    ['only blank lines', { lines: [{ time: 0, text: '' }] }],
    ["another song's lyrics", { key: 'previous', lines: [{ time: 1, text: 'old' }] }]
  ])('leaves the clipboard alone: %s', async (_name, payload) => {
    await copy(payload)
    expect(h.write).not.toHaveBeenCalled()
    expect(h.notify).toHaveBeenCalledOnce()
  })
})
