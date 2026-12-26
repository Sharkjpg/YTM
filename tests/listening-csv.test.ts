/** Tests for the listening-history CSV export: the text format and reading the unsaved listen. */
import { describe, expect, it, vi } from 'vitest'
import { PlayCounter } from '../src/plugins/listening-stats/counter'
import type { PlayRecord } from '../src/shared/listening'
import { listeningCsv } from '../src/shared/listening-csv'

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
