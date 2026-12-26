/** Tests for the listening-history CSV export: the text format and reading the unsaved listen. */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { listeningStatsPlugin } from '../src/plugins/listening-stats'
import { PlayCounter } from '../src/plugins/listening-stats/counter'
import type { PlayRecord } from '../src/shared/listening'
import { listeningCsv } from '../src/shared/listening-csv'

/** Where the mocked save dialog points; set by the export test. */
const dialogTarget = vi.hoisted(() => ({ path: '' }))
// Only the Electron parts the plugin touches on start and export.
vi.mock('electron', () => ({
  app: {},
  dialog: { showSaveDialog: async () => ({ canceled: false, filePath: dialogTarget.path }) },
  ipcMain: { handle: () => {}, on: () => {}, removeHandler: () => {}, removeListener: () => {} }
}))

/** A stored record with selected fields replaced. */
const play = (over: Partial<PlayRecord> = {}): PlayRecord => ({
  videoId: 'abcdefghijk', title: 'Song', artist: 'Artist', album: '', thumbnail: '', playedAt: Date.UTC(2026, 0, 2, 3, 4, 5),
  listenedSeconds: 42, duration: 180, source: 'live', ...over
})
/** CSV lines without the BOM and the final CRLF. */
const lines = (plays: PlayRecord[]): string[] => listeningCsv(plays).slice(1, -2).split('\r\n')

// The CSV text itself: framing, escaping, formula safety and the empty store.
describe('listeningCsv', () => {
  it('writes a BOM, a header and one CRLF row per record', () => {
    const csv = listeningCsv([play(), play({ listenedSeconds: null, source: 'takeout' })])
    expect(csv).toMatch(/^\uFEFFplayed_at,title,[\s\S]*\r\n$/) // BOM first, CRLF last
    expect(lines([play(), play()])).toHaveLength(3)
    expect(csv).toContain('\r\n2026-01-02T03:04:05.000Z,Song,Artist,,42,180,live,abcdefghijk,\r\n')
    expect(csv).toContain(',Song,Artist,,,180,takeout,')
  })
  // Delimiters inside a value must not split a row or column, and non-ASCII text must stay unchanged.
  it('quotes commas, quotes and line breaks, and keeps accented text', () => {
    const csv = listeningCsv([play({ title: 'a,b', artist: 'say "hi"', album: 'one\ntwo' }), play({ title: 'Beyoncé – Déjà Vu' })])
    expect(csv).toContain(',"a,b","say ""hi""","one\ntwo",')
    expect(csv).toContain(',Beyoncé – Déjà Vu,')
  })
  // Spreadsheets can run text starting with =, +, - or @ as a formula; negative numbers must stay numeric.
  it('neutralises formula prefixes in text only', () => {
    const row = lines([play({ title: '=1+1', artist: '+x', album: '-y', videoId: '@zzzzzz', duration: -1 })])[1]
    expect(row).toContain(",'=1+1,'+x,'-y,42,-1,live,'@zzzzzz,")
  })
  // With no plays the export is still a file with its column header and no data rows.
  it('gives only the header for an empty store', () => expect(lines([])).toHaveLength(1))
})
// The export reads the unsaved listen; reading it must neither write nor end it.
describe('PlayCounter.pending', () => {
  it('reports a counted, unsaved listen without ending it', () => {
    const sink = vi.fn()
    const counter = new PlayCounter(sink, () => 1000)
    const state = { hasTrack: true, isAd: false, videoId: 'abcdefghijk', title: 'Song', artist: '', album: '', artworkUrl: '', duration: 4, isPlaying: true }
    counter.update({ ...state, currentTime: 0 })
    expect(counter.pending()).toBeNull() // not listened long enough yet
    counter.update({ ...state, currentTime: 2 })
    expect(counter.pending()).toMatchObject({ playedAt: 1000, listenedSeconds: 2 })
    expect(sink).not.toHaveBeenCalled()
  })
})
// The listen in progress is not in the file yet; its exported row must still look like a saved one.
describe('export command', () => {
  it('cleans the unsaved listen the same way as a stored one', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ytm-csv-'))
    dialogTarget.path = join(dir, 'out.csv')
    let listen: (e: { state: object }) => void = () => {}
    let exportCsv: () => unknown = () => {}
    // Minimal plugin context: capture the player-state listener and the export command.
    const ctx = {
      services: {
        userDataPath: dir,
        windows: { mainWindow: null, ytmContents: () => null, closeRecap: () => {} },
        store: { onChange: (fn: typeof listen) => ((listen = fn), () => {}) }
      },
      settings: { get: () => ({}) },
      setStatus: () => {},
      onAction: () => {},
      log: () => {},
      registerCommands: (list: { id: string; run: () => unknown }[]) => (exportCsv = list.find((c) => c.id === 'listening:export')!.run)
    }
    const stop = await listeningStatsPlugin.start(ctx as never)
    const state = { hasTrack: true, isAd: false, videoId: 'abcdefghijk', title: '\t=1+1\n x', artist: '', album: '', artworkUrl: 'data:x', duration: 4, isPlaying: true }
    listen({ state: { ...state, currentTime: 0 } })
    listen({ state: { ...state, currentTime: 2 } }) // half of a 4 s track: counted, still playing
    await exportCsv()
    const row = readFileSync(dialogTarget.path, 'utf8').split('\r\n')[1]
    expect(row).toContain(",'=1+1 x,,,2,4,live,abcdefghijk,") // whitespace collapsed, formula guard applied, data: URL dropped
    expect(row.endsWith(',abcdefghijk,')).toBe(true)
    ;(stop as () => void)()
    rmSync(dir, { recursive: true, force: true })
  })
})
