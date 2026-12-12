import { BAR_ADDONS, PLAYER_BAR_PLUGIN, QUICK_ACTIONS } from '../../shared/player-bar'
import { SETTINGS_TABS, pluginsForTab } from '../../shared/settings-schema'
import type { PluginInfo } from '../../shared/types'
import { usePlugins } from '../hooks/useYtmd'
import { Switch } from './controls'

/** Add-ons: every plugin's on/off switch in one list, plus which ones get a button on the bottom player bar. */
export function AddonsTab(): React.JSX.Element {
  const { plugins } = usePlugins()
  const nativeBar = plugins.find((p) => p.id === PLAYER_BAR_PLUGIN)
  const bar = nativeBar ?? plugins.find((p) => p.id === 'enhancements')
  const buttons = nativeBar ? BAR_ADDONS : QUICK_ACTIONS
  const barOn = bar?.enabled === true && (nativeBar !== undefined || bar.settings.quickButtons !== false)
  const shownOnBar = (key: string): boolean => bar?.settings[key] !== false
  const enabled = (id: string): boolean => plugins.some((p) => p.id === id && p.enabled)

  // Same grouping and order as the other tabs (plugins with their own panels, like the shortcuts, are left out).
  const groups = SETTINGS_TABS.map((t) => ({ tab: t, items: pluginsForTab(plugins, t.id) })).filter((g) => g.items.length > 0)

  const row = (p: PluginInfo): React.JSX.Element => {
    const barAddon = buttons.find(a => a.plugins.includes(p.id))
    // The EQ button serves both Equalizer and Sound: show its switch once, on the first of them.
    const ownsBarSwitch = bar !== undefined && barAddon !== undefined && barAddon.plugins[0] === p.id
    const barUsable = barOn && barAddon !== undefined && barAddon.plugins.some(enabled)
    return (
      <li key={p.id} className="flex items-center gap-3 px-4 py-2.5">
        <div className="min-w-0 flex-1">
          <div className="text-fg">{p.name}</div>
          <div className="text-[11px] text-muted">{p.description}</div>
        </div>
        {ownsBarSwitch && barAddon ? (
          <label className={`flex items-center gap-2 text-[11px] ${barUsable ? 'text-muted' : 'text-muted opacity-40'}`} title="Show a button for this add-on on the bottom player bar">
            On player bar
            <Switch
              disabled={!barUsable}
              checked={barUsable && shownOnBar(barAddon.key)}
              label={`Show ${barAddon.label} on the player bar`}
              onChange={(v) => {
                if (barUsable) void window.ytmd.plugins.setSettings(bar.id, { [barAddon.key]: v })
              }}
            />
          </label>
        ) : (
          bar && barAddon && <span className="text-[11px] text-muted">Shares the {barAddon.label} button</span>
        )}
        <Switch checked={p.enabled} label={`Enable ${p.name}`} onChange={(v) => void window.ytmd.plugins.setEnabled(p.id, v)} />
      </li>
    )
  }

  return (
    <div className="space-y-3">
      {bar && (
        <section className="rounded-xl border border-line bg-panel">
          <div className="flex items-center gap-3 p-4">
            <div className="min-w-0 flex-1">
              <h3 className="text-[14px] font-semibold">Player bar buttons</h3>
              <p className="text-muted">{!nativeBar && !bar.enabled ? 'Enable Player Bar Enhancements below to use quick buttons.' : 'Buttons appear only while their add-on is enabled. Equalizer and Sound share one button.'}</p>
            </div>
            <Switch checked={barOn} label="Show add-on buttons on the player bar" disabled={!nativeBar && !bar.enabled} onChange={(v) => {
              if (nativeBar) void window.ytmd.plugins.setEnabled(bar.id, v)
              else void window.ytmd.plugins.setSettings(bar.id, { quickButtons: v })
            }} />
          </div>
          <ul className={`flex flex-wrap gap-2 border-t border-line px-4 py-3 ${barOn ? '' : 'opacity-50'}`}>
            {buttons.map((a) => {
              const active = barOn && shownOnBar(a.key) && a.plugins.some(enabled)
              return (
                <li
                  key={a.key}
                  className={`rounded-full border px-2.5 py-0.5 text-[11px] ${active ? 'border-accent/60 bg-accent/15 text-fg' : 'border-line text-muted'}`}
                  title={active ? 'On the player bar' : 'Not on the player bar'}
                >
                  {a.label}
                </li>
              )
            })}
          </ul>
        </section>
      )}
      {groups.map(({ tab, items }) => (
        <section key={tab.id} className="rounded-xl border border-line bg-panel">
          <h3 className="px-4 pb-1 pt-3 text-[12px] font-semibold uppercase tracking-wide text-muted">{tab.label}</h3>
          <ul className="divide-y divide-line">{items.map(row)}</ul>
        </section>
      ))}
    </div>
  )
}
