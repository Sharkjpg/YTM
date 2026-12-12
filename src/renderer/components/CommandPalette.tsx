import { useEffect, useMemo, useRef, useState } from 'react'
import { rank } from '../../shared/fuzzy'
import type { CommandInfo } from '../../shared/types'

type Row = { kind: 'command'; c: CommandInfo } | { kind: 'search'; text: string }

/** Ctrl+K launcher: fuzzy search over every command, plus "search YouTube Music" for free text. Fully keyboard driven. */
export function CommandPalette(): React.JSX.Element {
  const [commands, setCommands] = useState<CommandInfo[]>([])
  const [query, setQuery] = useState('')
  const [index, setIndex] = useState(0)
  const input = useRef<HTMLInputElement>(null)
  const list = useRef<HTMLUListElement>(null)

  const refresh = (): void => {
    void window.ytmd.palette.list().then(setCommands)
    setQuery('')
    setIndex(0)
    input.current?.focus()
  }

  useEffect(() => {
    refresh()
    // The main process pings this channel each time the palette is shown.
    const off = window.ytmd.palette.onShow(refresh)
    return off
  }, [])

  // "? text" always searches; otherwise commands are ranked and a search row for the typed text comes last.
  const forced = query.trimStart().startsWith('?')
  const searchText = (forced ? query.trimStart().slice(1) : query).trim()
  const ranked = useMemo(() => (forced ? [] : rank(query, commands)), [query, commands, forced])
  const results = useMemo<Row[]>(
    () => [...ranked.map((c): Row => ({ kind: 'command', c })), ...(searchText.length >= 2 ? [{ kind: 'search', text: searchText } as Row] : [])],
    [ranked, searchText]
  )
  useEffect(() => setIndex(0), [query])
  useEffect(() => {
    list.current?.children[index]?.scrollIntoView({ block: 'nearest' })
  }, [index])

  const run = (row: Row | undefined): void => {
    if (!row) return
    if (row.kind === 'command') void window.ytmd.palette.run(row.c.id)
    else void window.ytmd.palette.run('nav:search', row.text)
  }

  const onKeyDown = (e: React.KeyboardEvent): void => {
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setIndex((i) => Math.min(results.length - 1, i + 1))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setIndex((i) => Math.max(0, i - 1))
    } else if (e.key === 'Enter') {
      e.preventDefault()
      run(results[index])
    } else if (e.key === 'Escape') {
      window.ytmd.palette.close()
    }
  }

  return (
    <div
      className="flex h-full justify-center bg-black/50 px-6 pt-[12vh] backdrop-blur-[2px]"
      onMouseDown={(e) => e.target === e.currentTarget && window.ytmd.palette.close()}
    >
      <div className="flex h-fit max-h-[70vh] w-full max-w-[620px] flex-col overflow-hidden rounded-2xl border border-line bg-bg shadow-2xl">
        <input
          ref={input}
          autoFocus
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={onKeyDown}
          spellCheck={false}
          placeholder="Type a command or search YouTube Music (? for search)"
          aria-label="Command palette"
          className="w-full border-b border-line bg-transparent px-4 py-3.5 text-[15px] outline-none placeholder:text-muted"
        />
        <ul ref={list} role="listbox" className="min-h-0 overflow-y-auto p-1.5">
          {results.length === 0 && <li className="px-3 py-6 text-center text-muted">No matching commands — keep typing to search YouTube Music</li>}
          {results.map((row, i) => (
            <li
              key={row.kind === 'command' ? row.c.id : 'search'}
              role="option"
              aria-selected={i === index}
              onMouseMove={() => setIndex(i)}
              onClick={() => run(row)}
              className={`flex cursor-pointer items-center justify-between gap-3 rounded-lg px-3 py-2 ${
                i === index ? 'bg-accent/20 text-fg' : 'text-fg/85'
              }`}
            >
              <span className="truncate">{row.kind === 'command' ? row.c.title : `Search YouTube Music for “${row.text}”`}</span>
              <span className="shrink-0 text-[11px] uppercase tracking-wider text-muted">{row.kind === 'command' ? row.c.group : 'Search'}</span>
            </li>
          ))}
        </ul>
        <div className="flex gap-4 border-t border-line px-4 py-2 text-[11px] text-muted">
          <span>↑↓ navigate</span>
          <span>↵ run</span>
          <span>esc close</span>
        </div>
      </div>
    </div>
  )
}
