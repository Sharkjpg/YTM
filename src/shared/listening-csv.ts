/**
 * Listening history as CSV: turns stored play records into spreadsheet-safe text.
 * Pure (no fs, no Electron); choosing and writing the file is the plugin's job.
 */
import type { PlayRecord } from './listening'

const HEADER = 'played_at,title,artist,album,listened_seconds,duration_seconds,source,video_id,thumbnail_url'

/** Encodes one cell: numbers stay as they are, unknown (null) stays empty, text is made safe. */
function cell(value: string | number | null): string {
  if (typeof value !== 'string') return value === null ? '' : String(value)
  // A spreadsheet may run text with these first characters as a formula; the apostrophe keeps it text.
  const text = /^[=+\-@]/.test(value) ? `'${value}` : value
  // Separators, quotes and line breaks need a quoted cell, with embedded quotes doubled.
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text
}

/** ISO 8601 UTC. A damaged, out-of-range time gives an empty cell instead of failing the whole export. */
function timestamp(ms: number): string {
  const date = new Date(ms)
  return Number.isNaN(date.getTime()) ? '' : date.toISOString()
}

/** One header row plus one row per record. The leading BOM makes Excel read the text as UTF-8. */
export function listeningCsv(plays: readonly PlayRecord[]): string {
  // Column order here must match HEADER.
  const rows = plays.map((p) => [timestamp(p.playedAt), p.title, p.artist, p.album, p.listenedSeconds, p.duration, p.source, p.videoId, p.thumbnail].map(cell).join(','))
  return `\uFEFF${[HEADER, ...rows].join('\r\n')}\r\n` // every line, the last one included, ends in CRLF
}
