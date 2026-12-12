import { useEffect, useRef, useState } from 'react'

export function Switch(props: { disabled?: boolean; checked: boolean; onChange: (v: boolean) => void; label: string }): React.JSX.Element {
  return (
    <button
      type="button"
      role="switch"
      disabled={props.disabled}
      aria-checked={props.checked}
      aria-label={props.label}
      onClick={() => props.onChange(!props.checked)}
      className={`relative h-5 w-9 shrink-0 rounded-full transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${props.checked ? 'bg-accent' : 'bg-fg/25'}`}
    >
      <span
        className={`absolute top-0.5 h-4 w-4 rounded-full bg-white transition-all ${props.checked ? 'left-[18px]' : 'left-0.5'}`}
      />
    </button>
  )
}

export function Btn(props: {
  onClick: () => void
  children: React.ReactNode
  danger?: boolean
  disabled?: boolean
  active?: boolean
  title?: string
}): React.JSX.Element {
  return (
    <button
      type="button"
      disabled={props.disabled}
      title={props.title}
      onClick={props.onClick}
      className={`shrink-0 rounded-md border px-3 py-1.5 transition-colors disabled:opacity-50 ${
        props.danger
          ? 'border-red-500/40 text-red-300 hover:bg-red-500/10'
          : props.active
            ? 'border-accent bg-accent/15 text-fg'
            : 'border-line bg-panel-2 hover:border-accent'
      }`}
    >
      {props.children}
    </button>
  )
}

export function Section(props: { title: string; description?: React.ReactNode; children?: React.ReactNode }): React.JSX.Element {
  return (
    <section className="rounded-xl border border-line bg-panel p-4">
      <div className="flex items-center justify-between gap-4">
        <div className="min-w-0">
          <div className="text-[14px] font-semibold">{props.title}</div>
          {props.description && <p className="text-muted">{props.description}</p>}
        </div>
        {props.children}
      </div>
    </section>
  )
}

/** Slider that updates instantly in the UI and commits (debounced) to the app: live preview, no flooding. */
export function Slider(props: {
  label: string
  value: number
  min: number
  max: number
  step?: number
  unit?: string
  onCommit: (v: number) => void
  width?: string
}): React.JSX.Element {
  const [local, setLocal] = useState(props.value)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => setLocal(props.value), [props.value])
  const pct = ((local - props.min) / (props.max - props.min)) * 100
  return (
    <div className="flex items-center gap-3">
      <input
        type="range"
        className={props.width ?? 'w-44'}
        min={props.min}
        max={props.max}
        step={props.step ?? 1}
        value={local}
        aria-label={props.label}
        style={{ ['--fill' as string]: `${pct}%` }}
        onChange={(e) => {
          const v = Number(e.target.value)
          setLocal(v)
          if (timer.current) clearTimeout(timer.current)
          timer.current = setTimeout(() => props.onCommit(v), 60)
        }}
      />
      <span className="w-14 text-right tabular-nums text-muted">
        {local}
        {props.unit ?? ''}
      </span>
    </div>
  )
}
