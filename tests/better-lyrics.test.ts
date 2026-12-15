import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { betterLyricsBridge } from '../src/plugins/lyrics/better-lyrics/inject'
import { BETTER_LYRICS_CSS } from '../src/plugins/lyrics/better-lyrics/css'
import { PAGE_HELPERS, bridgeSource } from '../src/plugins/lyrics/better-lyrics/source'
import { LyricsCache, normalizeLine } from '../src/plugins/lyrics/cache'
import { parseLrc, trackKey } from '../src/plugins/lyrics/lrc'
import { fetchLrclib } from '../src/plugins/lyrics/lrclib'
import { OffsetStore, MAX_OFFSET_ENTRIES } from '../src/plugins/lyrics/offsets'
import { parseLyricsPageMessage } from '../src/plugins/lyrics/page-messages'
import { sanitizeYtmResult } from '../src/plugins/lyrics/ytm-fallback'
import { PAGE_EVENT_LYRICS } from '../src/shared/constants'
import {
  clampOffset,
  estimateDuration,
  findActiveIndex,
  formatOffset,
  lineEnd,
  lyricTime,
  prepareLines,
  synthesizeWords,
  wordProgress
} from '../src/shared/lyrics'

describe('enhanced LRC (word / syllable timestamps)', () => {
  it('parses word tags into words and keeps the plain text', () => {
    const [line] = parseLrc('[00:10.00]<00:10.00>Hello <00:10.50>big <00:11.00>world<00:11.80>')
    expect(line.text).toBe('Hello big world')
    expect(line.words).toEqual([
      { time: 10, text: 'Hello ' },
      { time: 10.5, text: 'big ' },
      { time: 11, text: 'world' }
    ])
    expect(line.end).toBe(11.8) // the trailing tag marks where the line stops
  })

  it('supports syllable-level tags without spaces between them', () => {
    const [line] = parseLrc('[00:05.00]<00:05.00>Syl<00:05.30>la<00:05.60>ble')
    expect(line.text).toBe('Syllable')
    expect(line.words?.map((w) => w.text)).toEqual(['Syl', 'la', 'ble'])
  })

  it('applies [offset:] to word times and keeps text typed before the first tag', () => {
    const [line] = parseLrc('[offset:+500]\n[00:10.00]Intro <00:10.50>word')
    expect(line.time).toBe(9.5)
    expect(line.words).toEqual([
      { time: 9.5, text: 'Intro ' },
      { time: 10, text: 'word' }
    ])
  })

  it('shifts the words for repeated stamps and leaves ordinary lines without a words field', () => {
    const lines = parseLrc('[00:10.00][00:40.00]<00:10.00>Chorus <00:11.00>line\n[00:50.00]plain line')
    expect(lines.map((l) => l.time)).toEqual([10, 40, 50])
    expect(lines[1].words?.map((w) => w.time)).toEqual([40, 41])
    expect('words' in lines[2]).toBe(false)
  })
})

describe('offset calculation', () => {
  it('positive offset delays the lyrics, negative advances them', () => {
    const lines = parseLrc('[00:10.00]a\n[00:20.00]b')
    const at = (media: number, offset: number): number => findActiveIndex(lines, lyricTime(media, offset))
    expect(at(10, 0)).toBe(0)
    expect(at(10.2, 0.5)).toBe(-1) // +0.5s: line a is not up yet
    expect(at(10.5, 0.5)).toBe(0)
    expect(at(19.6, -0.5)).toBe(1) // -0.5s: line b comes in early
    expect(at(19.4, -0.5)).toBe(0)
  })

  it('clamps and rounds offsets and survives garbage', () => {
    expect(clampOffset(0.123456)).toBe(0.12)
    expect(clampOffset(99)).toBe(10)
    expect(clampOffset(-99)).toBe(-10)
    expect(clampOffset(NaN)).toBe(0)
    expect(clampOffset('0.5' as unknown as number)).toBe(0.5)
    expect(clampOffset(undefined as unknown as number)).toBe(0)
  })

  it('formats the pill readout', () => {
    expect(formatOffset(0)).toBe('0.0s')
    expect(formatOffset(0.5)).toBe('+0.5s')
    expect(formatOffset(-0.5)).toBe('−0.5s')
    expect(formatOffset(0.04)).toBe('0.0s')
    expect(formatOffset(1.26)).toBe('+1.3s')
  })
})

describe('word progress and line preparation', () => {
  it('wordProgress sweeps 0..1 and never leaves that range', () => {
    expect(wordProgress(10, 12, 9)).toBe(0)
    expect(wordProgress(10, 12, 11)).toBe(0.5)
    expect(wordProgress(10, 12, 13)).toBe(1)
    expect(wordProgress(10, 10, 10.1)).toBe(1) // zero-length word is instantly sung
  })

  it('caps the sweep after a long instrumental gap', () => {
    const line = { time: 10, text: 'Short line' }
    const end = lineEnd(line, 40)
    expect(end).toBeCloseTo(10 + estimateDuration('Short line') * 1.5, 5)
    expect(end).toBeLessThan(15)
    expect(lineEnd(line, 11.5)).toBe(11.5) // tight lines use the whole gap
    expect(lineEnd({ time: 10, text: 'x', end: 10.8 }, 40)).toBe(10.8) // source end wins
    expect(lineEnd({ time: 10, text: 'x', end: 50 }, 12)).toBe(12) // ...but never past the next line
  })

  it('synthesizes word timing proportional to length and covering the line', () => {
    const words = synthesizeWords('a loooong word', 0, 6)
    expect(words.map((w) => w.text)).toEqual(['a ', 'loooong ', 'word'])
    expect(words[0].time).toBe(0)
    expect(words[1].time).toBeGreaterThan(0)
    expect(words[2].time).toBeGreaterThan(words[1].time)
    expect(words[2].time).toBeLessThan(6)
    expect(synthesizeWords('   ', 0, 5)).toEqual([])
    expect(synthesizeWords('你好吗', 0, 3)).toHaveLength(3) // CJK splits per character
  })

  it('prepareLines adds end + words, keeps real word timing and leaves plain lyrics alone', () => {
    const out = prepareLines([
      { time: 1, text: 'first line here' },
      { time: 5, text: '' },
      { time: 8, text: 'real', words: [{ time: 8, text: 'real' }], end: 9 },
      { time: -1, text: 'unsynced' }
    ])
    expect(out[0].synthetic).toBe(true)
    expect(out[0].words?.length).toBe(3)
    expect(out[0].end).toBeLessThanOrEqual(5)
    expect(out[1]).toEqual({ time: 5, text: '', end: expect.any(Number) })
    expect(out[2].synthetic).toBeUndefined()
    expect(out[2].words).toEqual([{ time: 8, text: 'real' }])
    expect(out[3]).toEqual({ time: -1, text: 'unsynced' })
  })
})

describe('OffsetStore (per-track, persisted)', () => {
  const dirs: string[] = []
  const tmp = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'ytmd-offsets-'))
    dirs.push(dir)
    return join(dir, 'lyrics-offsets.json')
  }
  afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })))
  const keyA = trackKey('a', 'song a', '')
  const keyB = trackKey('b', 'song b', '')

  it('stores offsets per track and reloads them from disk', () => {
    const file = tmp()
    const store = new OffsetStore(file)
    expect(store.get(keyA)).toBe(0)
    expect(store.set(keyA, 0.5)).toBe(0.5)
    store.set(keyB, -1.234)
    store.flush()
    const again = new OffsetStore(file)
    expect(again.get(keyA)).toBe(0.5)
    expect(again.get(keyB)).toBe(-1.23)
  })

  it('clamps, forgets zero offsets and ignores invalid keys', () => {
    const file = tmp()
    const store = new OffsetStore(file)
    expect(store.set(keyA, 50)).toBe(10)
    store.set(keyA, 0)
    expect(store.get(keyA)).toBe(0)
    expect(store.set('../../evil', 1)).toBe(0)
    store.flush()
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({})
  })

  it('survives a corrupt file and bad entries', () => {
    const file = tmp()
    writeFileSync(file, '{nope')
    expect(new OffsetStore(file).get(keyA)).toBe(0)
    writeFileSync(file, JSON.stringify({ [keyA]: 0.4, [keyB]: 'x', '../../x': 1 }))
    const store = new OffsetStore(file)
    expect(store.get(keyA)).toBe(0.4)
    expect(store.get(keyB)).toBe(0)
  })

  it('has a bounded size', () => {
    expect(MAX_OFFSET_ENTRIES).toBeGreaterThan(100)
  })
})

describe('messages from the page are validated', () => {
  const key = trackKey('x', 'y', 'z')
  it('accepts well-formed offset and mode messages', () => {
    expect(parseLyricsPageMessage(JSON.stringify({ type: 'offset', key, offset: 0.5 }))).toEqual({ type: 'offset', key, offset: 0.5 })
    expect(parseLyricsPageMessage(JSON.stringify({ type: 'offset', key, offset: 99 }))).toEqual({ type: 'offset', key, offset: 10 })
    expect(parseLyricsPageMessage(JSON.stringify({ type: 'better', value: false }))).toEqual({ type: 'better', value: false })
  })
  it('rejects everything else', () => {
    for (const bad of [
      undefined,
      42,
      '{not json',
      'null',
      JSON.stringify({ type: 'offset', key: '../x', offset: 1 }),
      JSON.stringify({ type: 'offset', key, offset: 'soon' }),
      JSON.stringify({ type: 'offset', key, offset: null }),
      JSON.stringify({ type: 'better', value: 'yes' }),
      JSON.stringify({ type: 'exec', code: 'x' }),
      'x'.repeat(500)
    ]) {
      expect(parseLyricsPageMessage(bad)).toBeNull()
    }
  })
})

describe('LRCLIB response handling', () => {
  const query = { title: 'Song', artist: 'Artist', album: 'Album', duration: 200 }
  const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body })
  const notFound = { ok: false, status: 404, json: async () => ({}) }

  it('keeps enhanced word timing from a synced record', async () => {
    const r = await fetchLrclib(query, async () => ok({ syncedLyrics: '[00:01.00]<00:01.00>Hi <00:01.50>there<00:02.00>', plainLyrics: 'Hi there' }))
    expect(r?.synced[0].words?.map((w) => w.text)).toEqual(['Hi ', 'there'])
    expect(r?.synced[0].end).toBe(2)
  })

  it('returns plain lyrics when a record has no synced text', async () => {
    const r = await fetchLrclib(query, async () => ok({ syncedLyrics: null, plainLyrics: 'line one\nline two' }))
    expect(r?.synced).toEqual([])
    expect(r?.plain.map((l) => l.text)).toEqual(['line one', 'line two'])
  })

  it('treats a junk record as a miss and carries on to search', async () => {
    const paths: string[] = []
    const r = await fetchLrclib(query, async (url) => {
      const u = new URL(url)
      paths.push(u.pathname)
      if (u.pathname === '/api/search') return ok([{ trackName: 'Song', duration: 199, syncedLyrics: '[00:03.00]found' }])
      return ok({ syncedLyrics: '', plainLyrics: '', instrumental: false })
    })
    expect(paths).toEqual(['/api/get', '/api/get', '/api/search'])
    expect(r?.synced[0].text).toBe('found')
  })

  it('ignores a non-array search body and sends a client user agent', async () => {
    const headers: Record<string, string>[] = []
    const r = await fetchLrclib(
      query,
      async (url, init) => {
        headers.push(init?.headers ?? {})
        return new URL(url).pathname === '/api/search' ? ok({ error: 'weird' }) : notFound
      },
      'YTMDesktop/9.9.9'
    )
    expect(r).toBeNull()
    expect(headers[0]['User-Agent']).toBe('YTMDesktop/9.9.9')
  })
})

describe('YouTube Music fallback parsing', () => {
  it('turns cueRange items into timed lines with ends', () => {
    const r = sanitizeYtmResult({
      items: [
        { lyricLine: 'Second', cueRange: { startTimeMilliseconds: '4470', endTimeMilliseconds: '6000' } },
        { lyricLine: 'Hey', cueRange: { startTimeMilliseconds: '1850', endTimeMilliseconds: '4470', metadata: { id: '0' } } }
      ],
      plain: 'Hey\nSecond'
    })
    expect(r.timed).toEqual([
      { time: 1.85, text: 'Hey', end: 4.47 },
      { time: 4.47, text: 'Second', end: 6 }
    ])
    expect(r.plain).toBe('Hey\nSecond')
  })

  it('offers untimed android lines as plain text when the web endpoint had none', () => {
    const r = sanitizeYtmResult({ items: [{ lyricLine: 'one' }, { lyricLine: 'two' }], plain: null })
    expect(r.timed).toEqual([])
    expect(r.plain).toBe('one\ntwo')
  })

  it('is safe on hostile input', () => {
    expect(sanitizeYtmResult(null)).toEqual({ timed: [], plain: null })
    expect(sanitizeYtmResult('x')).toEqual({ timed: [], plain: null })
    expect(sanitizeYtmResult({ items: [null, 5, { lyricLine: 7 }, { lyricLine: 'ok\u0000', cueRange: { startTimeMilliseconds: 'abc' } }] }).timed).toEqual([])
  })
})

describe('cache keeps word timing', () => {
  it('round-trips words/end and drops malformed words', () => {
    expect(
      normalizeLine({ time: 1, text: 'a b', end: 3, words: [{ time: 1, text: 'a ' }, { time: 'x', text: 'b' }, null, { time: 2, text: 'b' }] })
    ).toEqual({ time: 1, text: 'a b', end: 3, words: [{ time: 1, text: 'a ' }, { time: 2, text: 'b' }] })
    expect(normalizeLine({ time: 1, text: 'a', end: 0.5 })).toEqual({ time: 1, text: 'a' })
    expect(normalizeLine({ time: 'x', text: 'a' })).toBeNull()
    expect(normalizeLine(null)).toBeNull()
  })

  it('serves cached synced lyrics instantly with their words (offline replay)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ytmd-cache-'))
    try {
      const cache = new LyricsCache(dir)
      const key = trackKey('a', 'b', 'c')
      cache.set(key, { status: 'synced', source: 'ytm', lines: [{ time: 1, text: 'hi there', end: 2, words: [{ time: 1, text: 'hi ' }, { time: 1.5, text: 'there' }] }] })
      const hit = new LyricsCache(dir).get(key)
      expect(hit?.source).toBe('ytm')
      expect(hit?.lines[0].words).toHaveLength(2)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('page script packaging', () => {
  it('every helper shipped into the page is self-contained (re-evaluates in an empty scope)', () => {
    for (const [name, fn] of Object.entries(PAGE_HELPERS)) {
      const rebuilt = new Function(`return (${fn.toString()})`)() as (...args: never[]) => unknown
      expect(typeof rebuilt, name).toBe('function')
    }
    const lines = [{ time: 1, text: 'a' }, { time: 5, text: 'b' }]
    const rebuilt = new Function(`return (${PAGE_HELPERS.findActiveIndex.toString()})`)() as typeof findActiveIndex
    expect(rebuilt(lines, 6)).toBe(1)
  })

  it('bridgeSource parses as one expression and uses the event the preload relays', () => {
    const src = bridgeSource()
    expect(() => new Function(`return ${src.replace(/;$/, '')}`)).not.toThrow()
    for (const name of Object.keys(PAGE_HELPERS)) expect(src).toContain(`${name}: function`)
    expect(betterLyricsBridge.toString()).toMatch(new RegExp(`['"]${PAGE_EVENT_LYRICS}['"]`))
  })

  it('the page UI never uses innerHTML (YouTube enforces Trusted Types)', () => {
    expect(betterLyricsBridge.toString()).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/)
  })

  it('animations stay paused unless playing: no `animation:` shorthand resets an earlier play-state in the same rule', () => {
    for (const [, body] of BETTER_LYRICS_CSS.matchAll(/\{([^{}]*)\}/g)) {
      const shorthand = body.search(/(^|[;\s])animation\s*:/)
      const state = body.search(/animation-play-state\s*:/)
      if (shorthand >= 0 && state >= 0) expect(state, body).toBeGreaterThan(shorthand)
    }
    expect(BETTER_LYRICS_CSS).toMatch(/\.bl-mesh \{[^}]*animation: bl-mesh[^}]*animation-play-state: paused/)
  })

  it('stylesheet is scoped to our own elements', () => {
    const css = BETTER_LYRICS_CSS.replace(/\/\*[\s\S]*?\*\//g, '')
    const preludes = [...css.matchAll(/([^{}]+)\{/g)].map((m) => m[1].trim()).filter((s) => !s.startsWith('@') && !/^(from|to|\d+%)$/.test(s))
    expect(preludes.length).toBeGreaterThan(20)
    for (const prelude of preludes) {
      for (const part of prelude.split(',').map((p) => p.trim()).filter((p) => !/^(from|to|\d+%)$/.test(p))) expect(part, part).toMatch(/^(#ytmd-bl|\.ytmd-bl-bar-btn|tp-yt-paper-tab\[ytmd-bl-ready\]|tp-yt-paper-tabs\.ytmd-bl-virtual)/)
    }
  })
})
