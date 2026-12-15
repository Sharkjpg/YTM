import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PlayStore } from '../src/plugins/listening-stats/store'
import { PlayIndex, SAME_LISTEN_WINDOW_MS, listenThreshold, mergePlays, normalizePlay, parseHistoryLines, serializePlay } from '../src/shared/listening'
import type { PlayRecord } from '../src/shared/listening'
import { cleanTakeoutArtist, cleanTakeoutTitle, parseTakeoutHistory, videoIdFromUrl } from '../src/shared/takeout'

const NOW = Date.parse('2026-06-01T12:00:00Z')

const music = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  header: 'YouTube Music',
  title: 'Watched Blinding Lights',
  titleUrl: 'https://music.youtube.com/watch?v=4NRXx6U8ABQ',
  subtitles: [{ name: 'The Weeknd - Topic', url: 'https://www.youtube.com/channel/UC0' }],
  time: '2024-05-01T10:00:00.000Z',
  products: ['YouTube'],
  activityControls: ['YouTube watch history'],
  ...over
})
const parse = (entries: unknown[]) => {
  const r = parseTakeoutHistory(JSON.stringify(entries), NOW)
  if (!r.ok) throw new Error(r.error)
  return r
}

describe('Takeout parser: which entries count', () => {
  it('keeps YouTube Music entries and drops regular YouTube videos', () => {
    const r = parse([
      music(),
      { header: 'YouTube', title: 'Watched Some vlog', titleUrl: 'https://www.youtube.com/watch?v=aaaaaaaaaaa', time: '2024-05-01T10:00:00Z' },
      music({ titleUrl: 'https://music.youtube.com/watch?v=bbbbbbbbbbb', title: 'Watched Another', time: '2024-05-02T10:00:00Z' })
    ])
    expect(r.total).toBe(3)
    expect(r.music).toBe(2)
    expect(r.skippedNotMusic).toBe(1)
    expect(r.plays.map((p) => p.videoId)).toEqual(['4NRXx6U8ABQ', 'bbbbbbbbbbb'])
  })

  it('recognises music by header OR by a music.youtube.com link', () => {
    const byUrl = parse([{ header: 'YouTube', title: 'Watched X', titleUrl: 'https://music.youtube.com/watch?v=ccccccccccc', time: '2024-05-01T10:00:00Z' }])
    expect(byUrl.music).toBe(1)
    const byHeader = parse([music({ titleUrl: 'https://www.youtube.com/watch?v=ddddddddddd' })])
    expect(byHeader.music).toBe(1)
    expect(byHeader.plays[0].videoId).toBe('ddddddddddd')
  })

  it('skips unusable music entries (removed video, no time, bad id, future / ancient dates) and says how many', () => {
    const r = parse([
      music({ titleUrl: undefined, title: 'Watched a video that has been removed' }),
      music({ time: undefined }),
      music({ time: 'not a date' }),
      music({ titleUrl: 'https://music.youtube.com/watch?v=' }),
      music({ time: '2999-01-01T00:00:00Z' }),
      music({ time: '1999-01-01T00:00:00Z' }),
      null,
      'junk',
      music({ titleUrl: 'https://music.youtube.com/watch?v=eeeeeeeeeee' })
    ])
    expect(r.plays).toHaveLength(1)
    expect(r.skippedInvalid).toBe(8)
  })
})

describe('Takeout parser: cleaning', () => {
  it('strips a leading "Watched " from the title (and only that)', () => {
    expect(cleanTakeoutTitle('Watched Blinding Lights')).toBe('Blinding Lights')
    expect(cleanTakeoutTitle('  Watched   Song  ')).toBe('Song')
    expect(cleanTakeoutTitle('Songs I Watched')).toBe('Songs I Watched')
    expect(cleanTakeoutTitle('Watched')).toBe('Watched')
    expect(cleanTakeoutTitle(undefined)).toBe('')
  })

  it('takes the artist from subtitles[0].name and strips " - Topic"', () => {
    const [p] = parse([music()]).plays
    expect(p.artist).toBe('The Weeknd')
    expect(p.title).toBe('Blinding Lights')
    expect(cleanTakeoutArtist('Daft Punk - Topic')).toBe('Daft Punk')
    expect(cleanTakeoutArtist('Artist-Topic')).toBe('Artist')
    expect(cleanTakeoutArtist('Topic Analysis')).toBe('Topic Analysis')
    expect(cleanTakeoutArtist(42)).toBe('')
  })

  it('copes with a missing or odd subtitles field', () => {
    for (const subtitles of [undefined, [], [null], 'nope', [{ url: 'x' }]]) {
      expect(parse([music({ subtitles })]).plays[0].artist).toBe('')
    }
  })

  it('extracts the video id from watch URLs only', () => {
    expect(videoIdFromUrl('https://music.youtube.com/watch?v=4NRXx6U8ABQ&list=RDAMVM4NRXx6U8ABQ')).toBe('4NRXx6U8ABQ')
    expect(videoIdFromUrl('https://www.youtube.com/watch?v=4NRXx6U8ABQ')).toBe('4NRXx6U8ABQ')
    expect(videoIdFromUrl('https://youtu.be/4NRXx6U8ABQ')).toBe('4NRXx6U8ABQ')
    expect(videoIdFromUrl('https://evil.example/watch?v=4NRXx6U8ABQ')).toBe('')
    expect(videoIdFromUrl('https://music.youtube.com/watch?v=../../etc')).toBe('')
    expect(videoIdFromUrl('not a url')).toBe('')
    expect(videoIdFromUrl(undefined)).toBe('')
  })

  it('records imported plays without a duration (nothing is invented) and without an album', () => {
    const [p] = parse([music()]).plays
    expect(p).toMatchObject({ source: 'takeout', listenedSeconds: null, duration: 0, album: '', thumbnail: '' })
    expect(p.playedAt).toBe(Date.parse('2024-05-01T10:00:00.000Z'))
  })
})

describe('Takeout parser: bad files', () => {
  it('explains an HTML export, invalid JSON and the wrong shape', () => {
    expect(parseTakeoutHistory('<html><body>', NOW)).toMatchObject({ ok: false, error: expect.stringMatching(/JSON/) })
    expect(parseTakeoutHistory('{ nope', NOW)).toMatchObject({ ok: false, error: expect.stringMatching(/not valid JSON/) })
    expect(parseTakeoutHistory('{"a":1}', NOW)).toMatchObject({ ok: false, error: expect.stringMatching(/list of entries/) })
  })

  it('reads a file with a byte-order mark', () => {
    const r = parseTakeoutHistory('﻿' + JSON.stringify([music()]), NOW)
    expect(r.ok && r.plays.length).toBe(1)
  })

  it('an empty history is fine (zero plays)', () => {
    const r = parse([])
    expect(r).toMatchObject({ total: 0, music: 0 })
  })
})

// ------------------------------------------------------------------ merge / de-duplication
const live = (videoId: string, playedAt: number, over: Partial<PlayRecord> = {}): PlayRecord => ({
  videoId,
  title: 'T',
  artist: 'A',
  album: 'Al',
  thumbnail: '',
  playedAt,
  listenedSeconds: 180,
  duration: 200,
  source: 'live',
  ...over
})
const imported = (videoId: string, playedAt: number): PlayRecord => ({ ...live(videoId, playedAt), album: '', listenedSeconds: null, duration: 0, source: 'takeout' })

describe('merge and de-duplication by (videoId, timestamp)', () => {
  const T = Date.parse('2024-05-01T10:00:00Z')

  it('adds new plays and ignores ones already stored', () => {
    const r = mergePlays([imported('aaaaaaaaaaa', T)], [imported('aaaaaaaaaaa', T), imported('aaaaaaaaaaa', T + 3_600_000), imported('bbbbbbbbbbb', T)])
    expect(r.added.map((p) => [p.videoId, p.playedAt])).toEqual([['aaaaaaaaaaa', T + 3_600_000], ['bbbbbbbbbbb', T]])
    expect(r.duplicates).toBe(1)
  })

  it('re-importing the same file never double counts', () => {
    const file = [imported('aaaaaaaaaaa', T), imported('bbbbbbbbbbb', T + 1000), imported('aaaaaaaaaaa', T + 500_000)]
    const first = mergePlays([], file)
    expect(first.added).toHaveLength(3)
    const second = mergePlays(first.added, file)
    expect(second.added).toHaveLength(0)
    expect(second.duplicates).toBe(3)
  })

  it('the same listen twice inside one file counts once; different seconds count separately', () => {
    const r = mergePlays([], [imported('aaaaaaaaaaa', T), imported('aaaaaaaaaaa', T + 400), imported('aaaaaaaaaaa', T + 1000)])
    expect(r.added).toHaveLength(2) // same second (T, T+400ms) merged; T+1s kept
  })

  it('an imported play matching a LIVE listen of the same track a few seconds apart is the same listen', () => {
    const l = live('aaaaaaaaaaa', T)
    expect(mergePlays([l], [imported('aaaaaaaaaaa', T + 7_000)]).added).toHaveLength(0)
    expect(mergePlays([l], [imported('aaaaaaaaaaa', T - 20_000)]).added).toHaveLength(0)
    // a genuine repeat much later, or a different track, is kept
    expect(mergePlays([l], [imported('aaaaaaaaaaa', T + SAME_LISTEN_WINDOW_MS + 5_000)]).added).toHaveLength(1)
    expect(mergePlays([l], [imported('bbbbbbbbbbb', T + 7_000)]).added).toHaveLength(1)
  })

  it('the live-window tolerance applies to imports only: two live plays of one track close together both count', () => {
    const index = new PlayIndex()
    index.add(live('aaaaaaaaaaa', T))
    expect(index.has(live('aaaaaaaaaaa', T + 10_000))).toBe(false)
  })

  it('keeps the live record (exact seconds) and drops the imported twin', () => {
    const r = mergePlays([live('aaaaaaaaaaa', T)], [imported('aaaaaaaaaaa', T + 2_000)])
    expect(r.added).toHaveLength(0)
    expect(r.duplicates).toBe(1)
  })
})

describe('the listen rule', () => {
  it('counts after 30 s, or half of a track shorter than a minute', () => {
    expect(listenThreshold(240)).toBe(30)
    expect(listenThreshold(60)).toBe(30)
    expect(listenThreshold(40)).toBe(20)
    expect(listenThreshold(10)).toBe(5)
    expect(listenThreshold(0)).toBe(30) // unknown length
    expect(listenThreshold(NaN)).toBe(30)
  })
})

describe('stored lines are never trusted', () => {
  it('normalizes and rejects bad records', () => {
    expect(normalizePlay({ videoId: 'abcdefghijk', title: 'x', playedAt: 5, listenedSeconds: 10, source: 'live' })).toMatchObject({ videoId: 'abcdefghijk', listenedSeconds: 10 })
    expect(normalizePlay({ videoId: '../etc', playedAt: 5 })).toBeNull()
    expect(normalizePlay({ videoId: 'abcdefghijk', playedAt: -1 })).toBeNull()
    expect(normalizePlay('x')).toBeNull()
    // a non-https cover is dropped, an imported play keeps "unknown duration"
    expect(normalizePlay({ videoId: 'abcdefghijk', playedAt: 5, thumbnail: 'javascript:alert(1)', source: 'takeout' })).toMatchObject({ thumbnail: '', listenedSeconds: null })
  })

  it('skips corrupt lines (e.g. a half-written last line after a crash)', () => {
    const good = serializePlay(live('abcdefghijk', 1000))
    const parsed = parseHistoryLines(good + '{"videoId":"abc' + '\n' + good.replace('1000', '2000') + 'garbage\n')
    expect(parsed.map((p) => p.playedAt)).toEqual([1000, 2000])
  })
})

describe('history file: append, import, re-import', () => {
  let dir = ''
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ytmd-history-'))
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('appends live listens and reads them back', async () => {
    const store = new PlayStore(join(dir, 'h.jsonl'))
    expect(await store.readAll()).toEqual([])
    store.append(live('abcdefghijk', 1000))
    store.append(live('abcdefghijk', 5_000_000))
    expect((await store.readAll()).map((p) => p.playedAt)).toEqual([1000, 5_000_000])
  })

  it('imports a Takeout file once; importing it again adds nothing; live plays are not duplicated', async () => {
    const store = new PlayStore(join(dir, 'h.jsonl'))
    const T = Date.parse('2026-05-20T10:00:00Z')
    store.append(live('4NRXx6U8ABQ', T, { title: 'Blinding Lights', artist: 'The Weeknd' }))
    const takeout = [
      music({ time: new Date(T + 4_000).toISOString() }), // the same listen as the live one, stamped a few seconds later
      music({ time: '2024-05-01T10:00:00.000Z' }),
      music({ titleUrl: 'https://music.youtube.com/watch?v=bbbbbbbbbbb', title: 'Watched B', time: '2024-05-02T10:00:00.000Z' })
    ]
    const parsed = parse(takeout)
    const first = await store.importPlays(parsed.plays)
    expect(first).toEqual({ added: 2, duplicates: 1 })
    const again = await store.importPlays(parsed.plays)
    expect(again).toEqual({ added: 0, duplicates: 3 })
    const all = await store.readAll()
    expect(all).toHaveLength(3)
    expect(all.filter((p) => p.source === 'live')).toHaveLength(1)
  })

  it('survives a half-written last line', async () => {
    const file = join(dir, 'h.jsonl')
    const store = new PlayStore(file)
    store.append(live('abcdefghijk', 1000))
    writeFileSync(file, readFileSync(file, 'utf8') + '{"videoId":"abcdefg', 'utf8')
    expect(await store.readAll()).toHaveLength(1)
    store.append(live('abcdefghijk', 2000)) // starts on a fresh line, so the damaged fragment does not swallow it
    expect((await store.readAll()).map((p) => p.playedAt)).toEqual([1000, 2000])
  })

  it('a Recap range switch re-uses the parsed history; writes keep it current, other changes drop it', async () => {
    const file = join(dir, 'h.jsonl')
    const store = new PlayStore(file)
    store.append(live('abcdefghijk', 1000))
    const first = await store.readAll()
    expect(await store.readAll()).toBe(first) // same parsed array: the file was not read and parsed again
    store.append(live('abcdefghijk', 5_000_000))
    const afterAppend = await store.readAll()
    expect(afterAppend).toBe(first)
    expect(afterAppend.map((p) => p.playedAt)).toEqual([1000, 5_000_000])
    await store.importPlays([{ ...live('bbbbbbbbbbb', 9_000_000), source: 'takeout' }])
    expect((await store.readAll()).map((p) => p.videoId)).toEqual(['abcdefghijk', 'abcdefghijk', 'bbbbbbbbbbb'])
    expect(await store.readAll()).toEqual(parseHistoryLines(readFileSync(file, 'utf8')))
    writeFileSync(file, readFileSync(file, 'utf8') + serializePlay(live('ccccccccccc', 10_000_000)), 'utf8') // changed elsewhere
    expect((await store.readAll()).map((p) => p.videoId)).toContain('ccccccccccc')
    store.clear()
    expect(await store.readAll()).toEqual([])
  })

  it('holds no parsed history once the Recap has not asked for a while', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const store = new PlayStore(join(dir, 'h.jsonl'))
      store.append(live('abcdefghijk', 1000))
      const first = await store.readAll()
      vi.advanceTimersByTime(3 * 60_000)
      const again = await store.readAll()
      expect(again).not.toBe(first)
      expect(again).toEqual(first)
    } finally {
      vi.useRealTimers()
    }
  })

  it('clear removes the file', async () => {
    const store = new PlayStore(join(dir, 'h.jsonl'))
    store.append(live('abcdefghijk', 1000))
    store.clear()
    expect(await store.readAll()).toEqual([])
    store.clear() // clearing twice is fine
  })
})
