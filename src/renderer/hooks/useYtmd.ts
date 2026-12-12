import { useCallback, useEffect, useState } from 'react'
import type { PlayerState, PluginInfo, UpdateStatus } from '../../shared/types'

function sameTitlebar(a: PlayerState, b: PlayerState): boolean {
  return a.hasTrack === b.hasTrack && a.isAd === b.isAd && a.title === b.title &&
    a.artist === b.artist && a.artworkUrl === b.artworkUrl && a.isPlaying === b.isPlaying
}

export function useTitlebarState(): PlayerState | null {
  return usePlayerState(sameTitlebar)
}

export function usePlayerState(equal?: (a: PlayerState, b: PlayerState) => boolean): PlayerState | null {
  const [state, setState] = useState<PlayerState | null>(null)
  useEffect(() => {
    let alive = true
    let last: PlayerState | null = null
    const update = (s: PlayerState): void => {
      if (!alive || (last && equal?.(last, s))) return
      last = s
      setState(s)
    }
    const off = window.ytmd.player.onState(update)
    void window.ytmd.player.getState().then((s) => { if (!last) update(s) })
    return () => {
      alive = false
      off()
    }
  }, [equal])
  return state
}

export function usePlugins(): { plugins: PluginInfo[]; refresh: () => void } {
  const [plugins, setPlugins] = useState<PluginInfo[]>([])
  const refresh = useCallback(() => {
    void window.ytmd.plugins.list().then(setPlugins)
  }, [])
  useEffect(() => {
    refresh()
    return window.ytmd.plugins.onChanged(setPlugins)
  }, [refresh])
  return { plugins, refresh }
}

/** The updater's status, kept live. `newer` is the version of an update that was found (and not yet installed), else ''. */
export function useUpdateStatus(): { status: UpdateStatus; setStatus: (s: UpdateStatus) => void; newer: string } {
  const [status, setStatus] = useState<UpdateStatus>({ state: 'idle' })
  useEffect(() => {
    let alive = true
    void window.ytmd.updates.getStatus().then((s) => alive && setStatus(s))
    const off = window.ytmd.updates.onStatus(setStatus)
    return () => {
      alive = false
      off()
    }
  }, [])
  const found = status.state === 'available' || status.state === 'downloading' || status.state === 'downloaded' || (status.state === 'error' && !!status.version)
  return { status, setStatus, newer: found ? (status.version ?? '') : '' }
}
