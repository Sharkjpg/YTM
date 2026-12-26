import { createHash } from 'node:crypto'
import { findActiveIndex } from '../../shared/lyrics'
import type { LyricLine, LyricWord } from '../../shared/types'

export { findActiveIndex }

const WORD_TAG = /<(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?>/g
const MAX_WORDS = 200

function stampSeconds(min: string, sec: string, frac: string | undefined): number {
  const ms = frac ? parseInt(frac.padEnd(3, '0').slice(0, 3), 10) / 1000 : 0
  return parseInt(min, 10) * 60 + parseInt(sec, 10) + ms
}

const cleanText = (s: string): string => s.replace(/[\u0000-\u001f\u007f]/g, ' ')

/**
 * Splits the part of a line after its "[mm:ss.xx]" stamps on enhanced-LRC word tags:
 * "<00:10.00>Hel<00:10.30>lo <00:10.80>world<00:11.40>". Each tag starts the text that follows it; a
 * trailing tag with no text only marks where the line stops. Returns null when there are no tags.
 */
function parseWordTags(rest: string, offset: number, lineStart: number): { words: LyricWord[]; end?: number } | null {
  const tags = [...rest.matchAll(WORD_TAG)]
  if (tags.length === 0) return null
  const words: LyricWord[] = []
  let end: number | undefined
  // Text in front of the first tag is sung from the start of the line.
  const lead = cleanText(rest.slice(0, tags[0].index ?? 0)).replace(/\s+/g, ' ')
  if (lead.trim() !== '') words.push({ time: lineStart, text: lead })

  tags.forEach((tag, i) => {
    const from = (tag.index ?? 0) + tag[0].length
    const to = i + 1 < tags.length ? (tags[i + 1].index ?? rest.length) : rest.length
    const text = cleanText(rest.slice(from, to)).replace(/\s+/g, ' ')
    const time = Math.max(0, stampSeconds(tag[1], tag[2], tag[3]) - offset)
    if (text.trim() === '') {
      // Whitespace-only segment: keep the space on the previous word; a trailing tag marks the line end.
      if (words.length > 0 && text !== '' && !/\s$/.test(words[words.length - 1].text)) words[words.length - 1].text += ' '
      if (i === tags.length - 1) end = time
      return
    }
    if (words.length < MAX_WORDS) words.push({ time, text })
  })
  if (words.length === 0) return null
  words[0].text = words[0].text.trimStart()
  words[words.length - 1].text = words[words.length - 1].text.trimEnd()
  return { words, end }
}

/**
 * Parses LRC ("[mm:ss.xx] text") into time-sorted lines.
 *  - several timestamps on one line ("[00:10.00][00:42.50]Chorus") expand into several lines
 *  - "[offset:+500]" (ms; positive = lyrics appear earlier) is applied
 *  - metadata tags ([ar:], [ti:], [al:], ...) are dropped
 *  - enhanced word tags ("<00:10.00>word") become `words` (word/syllable timing); the line's `text` is
 *    their concatenation, and a trailing tag sets the line's `end`
 *  - blank lyric lines are kept as '' (instrumental gaps)
 */
export function parseLrc(source: string): LyricLine[] {
  if (typeof source !== 'string') return []
  const lines: LyricLine[] = []
  let offset = 0
  const stamp = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g

  for (const raw of source.replace(/\r/g, '').split('\n')) {
    const offsetMatch = /^\s*\[offset:\s*([+-]?\d+)\s*\]/i.exec(raw)
    if (offsetMatch) {
      offset = parseInt(offsetMatch[1], 10) / 1000
      continue
    }
    const times: number[] = []
    let last = 0
    stamp.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = stamp.exec(raw)) !== null) {
      // Only leading timestamps count; stop at the first non-timestamp character.
      if (raw.slice(last, m.index).trim() !== '') break
      times.push(stampSeconds(m[1], m[2], m[3]))
      last = m.index + m[0].length
    }
    if (times.length === 0) continue

    const rest = raw.slice(last)
    const enhanced = parseWordTags(rest, offset, Math.max(0, times[0] - offset))
    const text = enhanced
      ? enhanced.words.map((w) => w.text).join('').replace(/\s+/g, ' ').trim().slice(0, 400)
      : cleanText(rest).trim().slice(0, 400)
    for (const t of times) {
      const line: LyricLine = { time: Math.max(0, t - offset), text }
      if (enhanced) {
        // Repeated stamps ("[00:10][00:40]") share the one set of word tags written for the first stamp.
        const shift = t - times[0]
        line.words = enhanced.words.map((w) => ({ time: w.time + shift, text: w.text }))
        if (enhanced.end !== undefined) line.end = enhanced.end + shift
      }
      lines.push(line)
    }
  }

  lines.sort((a, b) => a.time - b.time)
  return lines
}

/**
 * Synced lines -> "[mm:ss.xx]text" LRC, one line each; blank lines (instrumental gaps) keep their stamp.
 * Uses the lines' own times, never the per-song sync offset: that is a local playback correction, not part of the song.
 */
export function toLrc(lines: readonly LyricLine[]): string {
  const two = (n: number): string => String(n).padStart(2, '0')
  return lines
    .map((line) => {
      // Round to centiseconds BEFORE splitting, so 59.999 s carries into the minute instead of printing ":60".
      const cs = Math.max(0, Math.round(line.time * 100))
      // LRC has no hour field: minutes simply keep counting past 59.
      const stamp = `${two(Math.floor(cs / 6000))}:${two(Math.floor(cs / 100) % 60)}.${two(cs % 100)}`
      // A line break inside a text would start an unstamped line, so it becomes a space.
      return `[${stamp}]${line.text.replace(/[\r\n]+/g, ' ')}`
    })
    .join('\n')
}

/** Plain text -> display lines (no timing). */
export function plainToLines(text: string): LyricLine[] {
  return text
    .replace(/\r/g, '')
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ')
    .split('\n')
    .slice(0, 600)
    .map((t) => ({ time: -1, text: t.trim().slice(0, 400) }))
}

const NOISE =
  /\s*[([][^)\]]*\b(official|music video|video|audio|lyrics?|lyric video|visuali[sz]er|hd|hq|4k|mv|explicit|clean|remaster(?:ed)?|live)\b[^)\]]*[)\]]/gi

/** Strips "(Official Video)", "[Lyrics]" and similar noise that YouTube titles carry. */
export function cleanTitle(title: string): string {
  const cleaned = title.replace(NOISE, '').replace(/\s+/g, ' ').trim()
  return cleaned || title.trim()
}

/** "Artist - Topic" -> "Artist"; first of several artists. */
export function cleanArtist(artist: string): string {
  return artist
    .replace(/\s*-\s*Topic$/i, '')
    .split(/\s*(?:,|&|\bfeat\.?\b|\bft\.?\b| x )\s*/i)[0]
    .trim()
}

export function trackKey(artist: string, title: string, album: string): string {
  const norm = (s: string): string => s.toLowerCase().replace(/\s+/g, ' ').trim()
  return createHash('sha1').update(`${norm(cleanArtist(artist))}|${norm(cleanTitle(title))}|${norm(album)}`).digest('hex')
}
