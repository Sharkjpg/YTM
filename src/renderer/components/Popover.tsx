import { useEffect, useRef, useState } from 'react'
import { BAND_LABELS, EQ_PRESETS, bandKeys } from '../../plugins/equalizer/presets'
import type { PairPrompt, PluginInfo, PopoverKind, SettingValue } from '../../shared/types'
import { usePlugins } from '../hooks/useYtmd'
import { Btn, Slider, Switch } from './controls'
import { CloseIcon } from './icons'

/** Small player-bar panels (Equalizer / Sleep timer). Our own React page: the YouTube page can only ask for it by name. */
export function Popover(): React.JSX.Element {
  const [kind, setKind] = useState<PopoverKind | null>(null)
  // The page is reused between openings; a counter remounts the panel on every show, so a pairing request always
  // starts from scratch (fresh prompt and id, Allow disabled again, Deny focused) and never inherits the last one.
  const [shown, setShown] = useState(0)
  const { plugins } = usePlugins()

  useEffect(() => {
    let alive = true
    void window.ytmd.popover.getKind().then((k) => alive && k && setKind(k))
    const off = window.ytmd.popover.onShow((k) => {
      setKind(k)
      setShown((n) => n + 1)
    })
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') window.ytmd.popover.close()
    }
    window.addEventListener('keydown', onKey)
    return () => {
      alive = false
      off()
      window.removeEventListener('keydown', onKey)
    }
  }, [])

  const plugin = (id: string): PluginInfo | undefined => plugins.find((p) => p.id === id)

  return (
    // Full-size and transparent: a click anywhere outside the panel closes it.
    <div className="relative h-full w-full" onMouseDown={(e) => e.target === e.currentTarget && window.ytmd.popover.close()}>
      <div
        role="dialog"
        aria-label={kind === 'pair' ? 'Pair a device' : kind === 'sleep' ? 'Sleep timer' : 'Equalizer and sound'}
        className="absolute bottom-[104px] right-4 max-h-[calc(100%-24px)] w-[min(440px,calc(100%-32px))] overflow-y-auto rounded-2xl border border-line bg-panel/95 p-4 shadow-2xl backdrop-blur-xl"
      >
        {kind === 'pair' && <PairPanel key={shown} />}
        {kind === 'eq' && <EqualizerPanel eq={plugin('equalizer')} sound={plugin('sound')} />}
        {kind === 'sleep' && <SleepPanel timer={plugin('sleep-timer')} />}
      </div>
    </div>
  )
}

function PanelHeader(props: { title: string; right?: React.ReactNode }): React.JSX.Element {
  return (
    <div className="mb-3 flex items-center justify-between gap-3">
      <h2 className="text-[14px] font-semibold">{props.title}</h2>
      <div className="flex items-center gap-2">
        {props.right}
        <button
          type="button"
          aria-label="Close"
          title="Close (Esc)"
          onClick={() => window.ytmd.popover.close()}
          className="grid h-7 w-7 place-items-center rounded-md text-muted hover:bg-white/10 hover:text-fg"
        >
          <CloseIcon />
        </button>
      </div>
    </div>
  )
}

// ------------------------------------------------------------ pairing consent
/** How long Allow stays disabled after the panel appears, so a click aimed at something else cannot approve by accident. */
const ALLOW_DELAY_MS = 800

/**
 * "Allow Elgato Stream Deck to control playback?" Deny is focused, so Enter and Space mean Deny; Esc, a click outside
 * and the close button also deny. Approving takes a deliberate click on Allow. The code matches the one the
 * device shows, which is how the user knows this prompt belongs to the device they just paired.
 */
function PairPanel(): React.JSX.Element {
  const [prompt, setPrompt] = useState<PairPrompt | null>(null)
  const [ready, setReady] = useState(false)
  const deny = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    let alive = true
    void window.ytmd.popover.getPairPrompt().then((p) => alive && setPrompt(p))
    const t = setTimeout(() => setReady(true), ALLOW_DELAY_MS)
    return () => {
      alive = false
      clearTimeout(t)
    }
  }, [])
  useEffect(() => {
    if (prompt) deny.current?.focus()
  }, [prompt])

  if (!prompt) return <p className="text-muted">There is no pairing request right now.</p>
  const answer = (allow: boolean): void => window.ytmd.popover.answerPairing(prompt.id, allow)

  return (
    <div role="alertdialog" aria-labelledby="pair-title" aria-describedby="pair-detail">
      <h2 id="pair-title" className="mb-1 text-[15px] font-semibold">
        Allow “{prompt.client}” to control playback?
      </h2>
      <div className="my-3 rounded-xl border border-line bg-panel-2/60 py-3 text-center">
        <div className="text-[11px] uppercase tracking-wider text-muted">Pairing code</div>
        <div className="text-[34px] font-semibold tabular-nums tracking-[0.25em]" aria-label={`Pairing code ${prompt.code.split('').join(' ')}`}>
          {prompt.code}
        </div>
      </div>
      <p id="pair-detail" className="mb-4 text-muted">
        Only allow this if you just connected the Stream Deck plugin on this PC and its settings panel shows the <span className="text-fg">same code</span>.
        It will be able to play, pause, skip, change the volume and start playlists. You can disconnect every paired device any time with “Regenerate token”.
      </p>
      <div className="flex justify-end gap-2">
        <button
          ref={deny}
          type="button"
          autoFocus
          onClick={() => answer(false)}
          className="rounded-md border border-accent bg-accent/15 px-4 py-1.5 font-medium text-fg hover:bg-accent/25"
        >
          Deny
        </button>
        <button
          type="button"
          disabled={!ready}
          onClick={() => answer(true)}
          className="rounded-md border border-line bg-panel-2 px-4 py-1.5 text-fg transition-opacity hover:border-accent disabled:opacity-40"
        >
          Allow
        </button>
      </div>
    </div>
  )
}

// ------------------------------------------------------------------ equalizer
function Band(props: { label: string; value: number; onCommit: (v: number) => void }): React.JSX.Element {
  const [local, setLocal] = useState(props.value)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => setLocal(props.value), [props.value])
  return (
    <div className="flex w-full flex-col items-center gap-1.5">
      <span className="h-3 text-[10px] tabular-nums text-muted">{local > 0 ? `+${local}` : local}</span>
      <input
        type="range"
        className="eq-band"
        min={-12}
        max={12}
        step={0.5}
        value={local}
        aria-label={`${props.label} gain`}
        onChange={(e) => {
          const v = Number(e.target.value)
          setLocal(v)
          if (timer.current) clearTimeout(timer.current)
          timer.current = setTimeout(() => props.onCommit(v), 60)
        }}
        onDoubleClick={() => {
          setLocal(0)
          props.onCommit(0)
        }}
      />
      <span className="text-[10px] text-muted">{props.label.replace(' kHz', 'k').replace(' Hz', '')}</span>
    </div>
  )
}

function EqualizerPanel({ eq, sound }: { eq?: PluginInfo; sound?: PluginInfo }): React.JSX.Element {
  if (!eq) return <p className="text-muted">The equalizer is not available.</p>
  const s = eq.settings
  const num = (key: string, fallback = 0): number => (typeof s[key] === 'number' ? (s[key] as number) : fallback)

  // Touching any control turns the equalizer on, so a slider never silently does nothing.
  const apply = async (patch: Record<string, SettingValue>): Promise<void> => {
    if (!eq.enabled) await window.ytmd.plugins.setEnabled('equalizer', true)
    await window.ytmd.plugins.setSettings('equalizer', patch)
  }
  const normalize = sound?.settings['normalize'] === true
  const setNormalize = async (on: boolean): Promise<void> => {
    if (sound && !sound.enabled) await window.ytmd.plugins.setEnabled('sound', true)
    await window.ytmd.plugins.setSettings('sound', { normalize: on })
  }

  return (
    <>
      <PanelHeader
        title="Equalizer"
        right={<Switch label="Equalizer on" checked={eq.enabled} onChange={(v) => void window.ytmd.plugins.setEnabled('equalizer', v)} />}
      />
      <div className={eq.enabled ? '' : 'opacity-60'}>
        <div className="mb-3 flex items-center gap-2">
          <label htmlFor="eq-preset" className="text-muted">
            Preset
          </label>
          <select
            id="eq-preset"
            value={String(s['preset'] ?? 'flat')}
            onChange={(e) => void apply({ preset: e.target.value })}
            className="min-w-0 flex-1 rounded-md border border-line bg-panel-2 px-2 py-1 text-fg outline-none focus:border-accent"
          >
            {Object.entries(EQ_PRESETS).map(([id, p]) => (
              <option key={id} value={id}>
                {p.label}
              </option>
            ))}
            <option value="custom">Custom</option>
          </select>
          <Btn onClick={() => void apply({ preset: 'flat', boost: 100 })} title="Back to a flat response and 100% volume">
            Reset
          </Btn>
        </div>

        <div className="mb-3 grid grid-cols-10 gap-1 rounded-xl border border-line bg-panel-2/60 px-2 py-2.5">
          {BAND_LABELS.map((label, i) => (
            <Band key={label} label={label} value={num(bandKeys[i])} onCommit={(v) => void apply({ [bandKeys[i]]: v })} />
          ))}
        </div>

        <div className="space-y-2">
          <div className="flex items-center justify-between gap-3">
            <span>Bass boost</span>
            <Slider label="Bass boost" value={num('bassBoost')} min={0} max={12} step={0.5} unit=" dB" width="w-40" onCommit={(v) => void apply({ bassBoost: v })} />
          </div>
          <div className="flex items-center justify-between gap-3">
            <span title="Above 100% is limited to avoid clipping">Volume booster</span>
            <Slider label="Volume booster" value={num('boost', 100)} min={100} max={300} step={5} unit="%" width="w-40" onCommit={(v) => void apply({ boost: v })} />
          </div>
          <div className="flex items-center justify-between gap-3 border-t border-line pt-3">
            <div className="min-w-0">
              <div>Volume normalization</div>
              <div className="text-[11px] text-muted">Compressor that evens out quiet and loud songs.</div>
            </div>
            <Switch label="Volume normalization" checked={normalize} onChange={(v) => void setNormalize(v)} />
          </div>
        </div>
      </div>
    </>
  )
}

// ---------------------------------------------------------------- sleep timer
const MINUTE_CHOICES: { minutes: number; label: string }[] = [
  { minutes: 5, label: '5 min' },
  { minutes: 10, label: '10 min' },
  { minutes: 15, label: '15 min' },
  { minutes: 30, label: '30 min' },
  { minutes: 45, label: '45 min' },
  { minutes: 60, label: '1 h' },
  { minutes: 90, label: '1.5 h' },
  { minutes: 120, label: '2 h' }
]
const AFTER_CHOICES: { value: string; label: string; hint: string }[] = [
  { value: 'pause', label: 'Pause', hint: 'Stop playback, keep the window.' },
  { value: 'minimize', label: 'Pause + minimize', hint: 'Stop playback and minimize the window.' },
  { value: 'quit', label: 'Pause + quit', hint: 'Stop playback and close the app.' }
]

function SleepPanel({ timer }: { timer?: PluginInfo }): React.JSX.Element {
  const [custom, setCustom] = useState('')
  if (!timer) return <p className="text-muted">The sleep timer is not available.</p>
  const active = timer.status['active'] === true
  const after = String(timer.settings['afterAction'] ?? 'pause')

  const start = async (duration: string, extra: Record<string, SettingValue> = {}): Promise<void> => {
    if (!timer.enabled) await window.ytmd.plugins.setEnabled('sleep-timer', true)
    await window.ytmd.plugins.setSettings('sleep-timer', { duration, ...extra })
    await window.ytmd.plugins.runAction('sleep-timer', 'start')
  }
  const customMinutes = Math.round(Number(custom))
  const customValid = custom.trim() !== '' && Number.isFinite(customMinutes) && customMinutes >= 1 && customMinutes <= 1440

  return (
    <>
      <PanelHeader title="Sleep timer" />
      {active && (
        <div className="mb-4 rounded-xl border border-line bg-panel-2/60 p-4 text-center">
          <div className="text-[30px] font-semibold leading-none tabular-nums">{String(timer.status['remaining'] ?? '…')}</div>
          <div className="mt-1.5 text-muted">
            {/* The line under the big figure says whether the music is already fading,
             * then names the timer mode. */}
            {timer.status['fading'] === true ? 'Fading out…' : 'until playback stops'}
            {/* A song count is already the big figure above when it equals the mode, so the mode is not repeated. */}
            {timer.status['mode'] === timer.status['remaining'] ? '' : ` · ${String(timer.status['mode'] ?? '')}`}
          </div>
          <div className="mt-3 flex justify-center gap-2">
            <Btn onClick={() => void window.ytmd.plugins.runAction('sleep-timer', 'cancel')}>Cancel timer</Btn>
          </div>
        </div>
      )}

      <div className="mb-1 text-[11px] uppercase tracking-wider text-muted">{active ? 'Change to' : 'Stop playback in'}</div>
      <div className="mb-3 grid grid-cols-4 gap-1.5">
        {MINUTE_CHOICES.map((c) => (
          <Btn key={c.minutes} onClick={() => void start(String(c.minutes))}>
            {c.label}
          </Btn>
        ))}
      </div>
      <div className="mb-4 flex items-center gap-2">
        <Btn onClick={() => void start('track')}>End of this song</Btn>
        <input
          type="number"
          min={1}
          max={1440}
          value={custom}
          placeholder="Minutes"
          aria-label="Custom minutes"
          onChange={(e) => setCustom(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && customValid) void start('custom', { customMinutes })
          }}
          className="w-24 min-w-0 rounded-md border border-line bg-panel-2 px-2 py-1.5 text-fg outline-none focus:border-accent"
        />
        <Btn disabled={!customValid} onClick={() => void start('custom', { customMinutes })}>
          Start
        </Btn>
      </div>

      <div className="mb-1 text-[11px] uppercase tracking-wider text-muted">When the timer ends</div>
      <div className="grid grid-cols-3 gap-1.5" role="radiogroup" aria-label="When the timer ends">
        {AFTER_CHOICES.map((c) => (
          <Btn key={c.value} active={after === c.value} title={c.hint} onClick={() => void window.ytmd.plugins.setSettings('sleep-timer', { afterAction: c.value })}>
            {c.label}
          </Btn>
        ))}
      </div>
      <p className="mt-2 text-[11px] text-muted">The volume fades out over the last 10 seconds, then returns to its previous level.</p>
    </>
  )
}
