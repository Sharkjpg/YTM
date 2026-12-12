import { useCallback, useEffect, useRef, useState } from 'react'
import { accelKey, acceleratorFromKey, normalizeAccelerator, normalizeAppAccelerator } from '../../shared/accelerators'
import { APP_SHORTCUTS, FIXED_SHORTCUTS, GLOBAL_SHORTCUTS, defaultsOf } from '../../shared/shortcuts'
import type { ShortcutDef } from '../../shared/shortcuts'
import type { PluginInfo } from '../../shared/types'
import { usePlugins } from '../hooks/useYtmd'
import { Btn, Switch } from './controls'

type Scope = 'global' | 'app'

interface Recording {
  scope: Scope
  id: string
}

const PLUGIN_OF: Record<Scope, string> = { global: 'hotkeys', app: 'app-shortcuts' }

/** "Ctrl+Alt+Space" as key caps ("Super" is the Windows key). */
function KeyCaps({ accel }: { accel: string }): React.JSX.Element {
  return (
    <span className="flex flex-wrap items-center gap-1">
      {accel.split('+').map((part, i) => (
        <kbd key={`${part}-${i}`} className="rounded border border-white/20 bg-white/5 px-1.5 py-0.5 text-[11px] leading-4 text-fg">
          {part === 'Super' ? 'Win' : part}
        </kbd>
      ))}
    </span>
  )
}

function problemsOf(plugin: PluginInfo | undefined): Record<string, string> {
  try {
    const parsed = JSON.parse(String(plugin?.status['problems'] ?? '{}')) as Record<string, string>
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

/** Keyboard Shortcuts: global hotkeys and in-app keys, click-to-record with conflict detection. */
export function ShortcutsTab(): React.JSX.Element {
  const { plugins } = usePlugins()
  const [recording, setRecording] = useState<Recording | null>(null)
  const [live, setLive] = useState('')
  const [notice, setNotice] = useState<{ scope: Scope; id: string; text: string; reassign?: { otherId: string; accel: string } } | null>(null)
  const recordingRef = useRef<Recording | null>(null)

  const plugin = (scope: Scope): PluginInfo | undefined => plugins.find((p) => p.id === PLUGIN_OF[scope])
  const defs = (scope: Scope): ShortcutDef[] => (scope === 'global' ? GLOBAL_SHORTCUTS : APP_SHORTCUTS)
  const valueOf = (scope: Scope, id: string): string => String(plugin(scope)?.settings[id] ?? '')

  const set = useCallback((scope: Scope, patch: Record<string, string>): void => {
    void window.ytmd.plugins.setSettings(PLUGIN_OF[scope], patch)
  }, [])

  // Global shortcuts must not fire while a key is being recorded; the app also resumes them by itself after 30 s.
  const stopRecording = useCallback((): void => {
    if (!recordingRef.current) return
    recordingRef.current = null
    setRecording(null)
    setLive('')
    void window.ytmd.plugins.runAction('hotkeys', 'resume')
  }, [])

  const startRecording = (scope: Scope, id: string): void => {
    setNotice(null)
    if (!recordingRef.current) void window.ytmd.plugins.runAction('hotkeys', 'suspend')
    recordingRef.current = { scope, id }
    setRecording({ scope, id })
  }

  useEffect(() => {
    if (!recording) return
    const { scope, id } = recording
    const onKey = (e: KeyboardEvent): void => {
      e.preventDefault()
      e.stopImmediatePropagation() // the settings window's own Esc / Ctrl+F handlers must not see it
      if (e.repeat) return
      const mods = [e.ctrlKey && 'Ctrl', e.altKey && 'Alt', e.shiftKey && 'Shift', e.metaKey && 'Win'].filter(Boolean) as string[]
      if (e.code === 'Escape' && mods.length === 0) return stopRecording()
      const accel = acceleratorFromKey({ code: e.code, ctrl: e.ctrlKey, alt: e.altKey, shift: e.shiftKey, meta: e.metaKey })
      if (!accel) return setLive(mods.length ? `${mods.join('+')}+…` : '') // only modifiers so far

      const valid = scope === 'global' ? normalizeAccelerator(accel) : normalizeAppAccelerator(accel)
      if (!valid) {
        setNotice({ scope, id, text: scope === 'global' ? 'A global shortcut needs Ctrl, Alt or the Windows key together with another key, or a function key (F1-F24) on its own.' : 'That key cannot be used.' })
        return stopRecording()
      }
      const other = defs(scope).find((d) => d.id !== id && valueOf(scope, d.id) !== '' && accelKey(valueOf(scope, d.id)) === accelKey(valid))
      if (other) {
        setNotice({ scope, id, text: `${valid} is already used for “${other.label}”.`, reassign: { otherId: other.id, accel: valid } })
        return stopRecording()
      }
      set(scope, { [id]: valid })
      stopRecording()
    }
    const onBlur = (): void => stopRecording()
    window.addEventListener('keydown', onKey, true)
    window.addEventListener('blur', onBlur)
    return () => {
      window.removeEventListener('keydown', onKey, true)
      window.removeEventListener('blur', onBlur)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [recording])

  useEffect(() => () => {
    if (recordingRef.current) void window.ytmd.plugins.runAction('hotkeys', 'resume')
  }, [])

  const renderSection = (scope: Scope, title: string, description: string): React.JSX.Element => {
    const info = plugin(scope)
    const problems = problemsOf(info)
    const enabled = info?.enabled === true
    return (
      <section className="rounded-xl border border-line bg-panel">
        <div className="flex items-center gap-3 p-4">
          <div className="min-w-0 flex-1">
            <h3 className="text-[14px] font-semibold">{title}</h3>
            <p className="text-muted">{description}</p>
          </div>
          <Btn onClick={() => set(scope, defaultsOf(defs(scope)))} title="Restore every shortcut in this list to its default">
            Reset to defaults
          </Btn>
          <Switch checked={enabled} label={`Enable ${title}`} onChange={(v) => void window.ytmd.plugins.setEnabled(PLUGIN_OF[scope], v)} />
        </div>
        <ul className={`divide-y divide-line border-t border-line ${enabled ? '' : 'opacity-50'}`}>
          {defs(scope).map((d) => {
            const value = valueOf(scope, d.id)
            const isRecording = recording?.scope === scope && recording.id === d.id
            const problem = problems[d.id]
            const note = notice && notice.scope === scope && notice.id === d.id ? notice : null
            return (
              <li key={d.id} className="px-4 py-2.5">
                <div className="flex items-center gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="text-fg">{d.label}</div>
                    {d.hint && <div className="text-[11px] text-muted">{d.hint}</div>}
                  </div>
                  <button
                    type="button"
                    disabled={!enabled}
                    aria-label={`Shortcut for ${d.label}: ${value || 'not set'}. Click to change.`}
                    onClick={() => (isRecording ? stopRecording() : startRecording(scope, d.id))}
                    className={`flex min-h-[30px] w-[210px] items-center justify-center rounded-md border px-2 py-1 transition-colors ${
                      isRecording ? 'border-accent bg-accent/15 text-fg' : problem ? 'border-red-500/60 hover:border-accent' : 'border-line bg-panel-2 hover:border-accent'
                    }`}
                  >
                    {isRecording ? <span className="animate-pulse text-fg">{live || 'Press keys…  (Esc cancels)'}</span> : value ? <KeyCaps accel={value} /> : <span className="text-muted">Not set</span>}
                  </button>
                  <button
                    type="button"
                    disabled={!enabled || !value}
                    aria-label={`Clear shortcut for ${d.label}`}
                    title="Clear"
                    onClick={() => set(scope, { [d.id]: '' })}
                    className="grid h-[30px] w-[30px] place-items-center rounded-md text-muted hover:bg-white/10 hover:text-fg disabled:opacity-30"
                  >
                    ×
                  </button>
                </div>
                {problem && <div className="mt-1 text-[11px] text-red-400">⚠ {problem}</div>}
                {note && (
                  <div className="mt-1 flex flex-wrap items-center gap-2 text-[11px] text-amber-300">
                    <span>⚠ {note.text}</span>
                    {note.reassign && (
                      <button
                        type="button"
                        className="rounded border border-amber-300/40 px-2 py-0.5 hover:bg-amber-300/10"
                        onClick={() => {
                          set(scope, { [note.reassign!.otherId]: '', [d.id]: note.reassign!.accel })
                          setNotice(null)
                        }}
                      >
                        Use it here and unbind the other
                      </button>
                    )}
                  </div>
                )}
              </li>
            )
          })}
        </ul>
      </section>
    )
  }

  return (
    <div className="space-y-3">
      {renderSection('global', 'Global hotkeys', 'Work everywhere: minimized to the tray, or while you are in a game or another app. Windows or another program may already own some combinations.')}
      {renderSection('app', 'In-app shortcuts', 'Work while the YTM Desktop window has focus. They are ignored while you type in a text field such as search.')}
      <section className="rounded-xl border border-line bg-panel p-4">
        <h3 className="mb-2 text-[14px] font-semibold">Fixed keys</h3>
        <ul className="grid grid-cols-2 gap-x-6 gap-y-1">
          {FIXED_SHORTCUTS.map((f) => (
            <li key={f.keys} className="flex items-center justify-between gap-3">
              <span className="text-muted">{f.label}</span>
              <span className="text-[11px] text-fg">{f.keys}</span>
            </li>
          ))}
        </ul>
      </section>
    </div>
  )
}
