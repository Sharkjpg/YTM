import { useEffect, useState } from 'react'
import type { NavState } from '../../shared/types'
import { useTitlebarState, usePlugins, useUpdateStatus } from '../hooks/useYtmd'
import { Ticker } from './Ticker'
import { BackIcon, CloseIcon, CommandIcon, ForwardIcon, GearIcon, LyricsIcon, MaximizeIcon, MinimizeIcon, MiniIcon, RestoreIcon } from './icons'

/**
 * Every control in the bar shares one box (36px tall), one hover/active/focus treatment and `no-drag`, so a click can
 * never start a window drag, and a double-click on a button never reaches the bar's "maximize" handler.
 */
function IconButton(props: {
  title: string
  onClick: () => void
  children: React.ReactNode
  danger?: boolean
  wide?: boolean
  disabled?: boolean
}): React.JSX.Element {
  return (
    <button
      type="button"
      title={props.title}
      aria-label={props.title}
      disabled={props.disabled}
      onClick={props.onClick}
      onDoubleClick={(e) => e.stopPropagation()}
      className={`no-drag grid h-[36px] shrink-0 place-items-center text-muted transition-colors focus-visible:-outline-offset-2 disabled:pointer-events-none disabled:opacity-30 ${
        props.wide ? 'w-[46px]' : 'w-[40px]'
      } ${props.danger ? 'hover:bg-[#e81123] hover:text-white active:bg-[#c50f1f] active:text-white' : 'hover:bg-white/10 hover:text-fg active:bg-white/15'}`}
    >
      {props.children}
    </button>
  )
}

function useNavState(): NavState {
  const [nav, setNav] = useState<NavState>({ canGoBack: false, canGoForward: false })
  useEffect(() => {
    let alive = true
    void window.ytmd.nav.getState().then((s) => alive && setNav(s))
    const off = window.ytmd.nav.onState(setNav)
    return () => {
      alive = false
      off()
    }
  }, [])
  return nav
}

export function Titlebar(): React.JSX.Element {
  const state = useTitlebarState()
  const nav = useNavState()
  const { plugins } = usePlugins()
  const { newer } = useUpdateStatus()
  const [maximized, setMaximized] = useState(false)
  const miniEnabled = plugins.find((p) => p.id === 'mini-player')?.enabled ?? false
  const lyricsEnabled = plugins.find((p) => p.id === 'lyrics')?.enabled ?? false

  useEffect(() => {
    void window.ytmd.window.isMaximized().then(setMaximized)
    return window.ytmd.window.onMaximizedChange(setMaximized)
  }, [])

  const hasTrack = Boolean(state?.hasTrack && state.title && !state.isAd)
  const nowPlaying = hasTrack ? `${state!.title}${state!.artist ? ' — ' + state!.artist : ''}` : ''

  return (
    <header
      className="drag relative flex h-[36px] select-none items-center border-b border-white/5 bg-bg/80 backdrop-blur-md"
      onDoubleClick={() => window.ytmd.window.toggleMaximize()}
    >
      <div className="flex min-w-0 flex-1 basis-0 items-center gap-2 pl-3 pr-3">
        <span className="grid h-4 w-4 shrink-0 place-items-center rounded-full bg-accent text-[8px] text-white shadow-[0_0_10px_var(--color-accent)]">▶</span>
        <span className="shrink-0 text-[12px] font-semibold tracking-wide max-[760px]:hidden">YTM Desktop</span>
        <div className="flex shrink-0 items-center">
          <IconButton title="Back (Alt+Left)" disabled={!nav.canGoBack} onClick={() => window.ytmd.nav.back()}>
            <BackIcon />
          </IconButton>
          <IconButton title="Forward (Alt+Right)" disabled={!nav.canGoForward} onClick={() => window.ytmd.nav.forward()}>
            <ForwardIcon />
          </IconButton>
        </div>
        {hasTrack && (
          <div className="flex min-w-0 items-center gap-2">
            {state!.artworkUrl && <img src={state!.artworkUrl} alt="" className="h-5 w-5 shrink-0 rounded-[4px] object-cover" draggable={false} />}
            {/* The playing dot pulses in a few discrete steps (pulse-steps in index.css): a smooth CSS pulse made this whole
                window composite a frame on every display refresh for as long as music played. */}
            <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${state!.isPlaying ? 'pulse-steps bg-accent' : 'bg-muted/60'}`} aria-hidden="true" />
            {/* no-drag only on the text itself so hovering can scroll it; the rest of the bar still drags the window. */}
            <Ticker text={nowPlaying} className="no-drag min-w-0 max-w-[min(420px,34vw)] text-[12px] text-muted" />
          </div>
        )}
      </div>

      {/* One search entry point: this compact trigger opens the palette (which also searches YouTube Music). */}
      <button
        type="button"
        onClick={() => window.ytmd.palette.open()}
        onDoubleClick={(e) => e.stopPropagation()}
        title="Search, jump and run commands (Ctrl+K)"
        aria-label="Open command palette"
        className="no-drag mx-2 flex h-[26px] shrink-0 items-center gap-2 rounded-md border border-white/10 bg-white/5 px-2 text-[12px] text-muted transition-colors hover:border-white/20 hover:bg-white/10 hover:text-fg"
      >
        <CommandIcon className="shrink-0" />
        <span className="max-[900px]:hidden">Search</span>
        <kbd className="rounded border border-white/15 px-1 text-[10px] leading-4 max-[700px]:hidden">Ctrl K</kbd>
      </button>

      <div className="flex min-w-0 flex-1 basis-0 items-center justify-end">
        {lyricsEnabled && (
          <IconButton title="Lyrics side panel (L)" onClick={() => window.ytmd.lyrics.toggle()}>
            <LyricsIcon />
          </IconButton>
        )}
        {miniEnabled && (
          <IconButton title="Mini player" onClick={() => window.ytmd.window.toggleMiniPlayer()}>
            <MiniIcon />
          </IconButton>
        )}
        <IconButton
          title={newer ? `Update available: v${newer}. Open Settings` : 'Settings & plugins'}
          onClick={() => window.ytmd.window.openSettings(newer ? 'account' : undefined)}
        >
          <span className="relative grid place-items-center">
            <GearIcon />
            {newer && <span className="absolute -right-1 -top-1 h-2 w-2 rounded-full bg-accent shadow-[0_0_6px_var(--color-accent)]" aria-hidden="true" />}
          </span>
        </IconButton>
        <span className="mx-1 h-[16px] w-px shrink-0 bg-white/10" aria-hidden="true" />
        <IconButton title="Minimize" wide onClick={() => window.ytmd.window.minimize()}>
          <MinimizeIcon />
        </IconButton>
        <IconButton title={maximized ? 'Restore' : 'Maximize'} wide onClick={() => window.ytmd.window.toggleMaximize()}>
          {maximized ? <RestoreIcon /> : <MaximizeIcon />}
        </IconButton>
        <IconButton title="Close" wide danger onClick={() => window.ytmd.window.close()}>
          <CloseIcon />
        </IconButton>
      </div>
    </header>
  )
}
