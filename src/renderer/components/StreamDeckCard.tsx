import { useEffect, useState } from 'react'
import type { PluginInfo, SettingField } from '../../shared/types'
import { Btn, Switch } from './controls'

type Tone = 'green' | 'red' | 'amber' | 'blue'

const TONE: Record<Tone, string> = {
  green: 'bg-emerald-500/15 text-emerald-400',
  red: 'bg-red-500/15 text-red-400',
  amber: 'bg-amber-400/15 text-amber-300',
  blue: 'bg-sky-400/15 text-sky-300'
}

/** What the status badge says, derived from the status the API plugin publishes (no secrets in it). */
export function connectionBadge(status: PluginInfo['status'], now: number): { tone: Tone; text: string } {
  if (status['error']) return { tone: 'red', text: String(status['error']) }
  if (status['running'] !== true) return { tone: 'amber', text: 'Starting…' }
  const clients = Number(status['clients'] ?? 0)
  if (status['pairing'] === 'waiting for your approval') return { tone: 'amber', text: 'Waiting for your approval…' }
  if (clients > 0) return { tone: 'green', text: `Connected · ${clients} device${clients === 1 ? '' : 's'}` }
  const armedUntil = Number(status['armedUntil'] ?? 0)
  if (armedUntil > now) return { tone: 'blue', text: `Ready to pair · ${Math.max(0, Math.ceil((armedUntil - now) / 1000))} s` }
  return { tone: 'red', text: 'Not connected' }
}

function field(plugin: PluginInfo, key: string): Extract<SettingField, { type: 'number' | 'boolean' | 'text' }> | undefined {
  return plugin.fields.find((f) => f.key === key) as Extract<SettingField, { type: 'number' | 'boolean' | 'text' }> | undefined
}

/** The Stream Deck card: one-click connect, live status, regenerate token, and the manual setup under "Advanced". */
export function StreamDeckCard({ plugin }: { plugin: PluginInfo }): React.JSX.Element {
  const [now, setNow] = useState(Date.now())
  const [confirming, setConfirming] = useState(false)
  const [shown, setShown] = useState<string | null>(null) // the real token, only after pressing Show
  const [copied, setCopied] = useState(false)
  const [downloadNote, setDownloadNote] = useState('')
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [])

  const badge = connectionBadge(plugin.status, now)
  const s = plugin.settings
  const armed = Number(plugin.status['armedUntil'] ?? 0) > now
  const commit = (patch: Record<string, string | number | boolean>): void => void window.ytmd.plugins.setSettings(plugin.id, patch)
  const hasToken = String(s['token'] ?? '') !== '' // the window only ever receives a mask, never the token
  const fetchToken = (): Promise<string> => window.ytmd.plugins.revealSecret(plugin.id, 'token')
  const portField = field(plugin, 'port')

  return (
    <section className="rounded-xl border border-line bg-panel">
      <div className="flex items-center gap-3 p-4">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-[14px] font-semibold">{plugin.name}</h3>
            {plugin.enabled && (
              <span role="status" className={`rounded-full px-2 py-0.5 text-[11px] ${TONE[badge.tone]}`}>
                ● {badge.text}
              </span>
            )}
          </div>
          <p className="mt-0.5 text-muted">{plugin.description}</p>
        </div>
        <Switch checked={plugin.enabled} label={`Enable ${plugin.name}`} onChange={(v) => void window.ytmd.plugins.setEnabled(plugin.id, v)} />
      </div>

      {plugin.enabled && (
        <div className="space-y-3 border-t border-line p-4">
          <ol className="list-inside list-decimal space-y-1 text-muted">
            <li>
              Press <span className="text-fg">Download Stream Deck Plugin</span> and double-click the file to install the <span className="text-fg">YTM Desktop</span> plugin in the Elgato Stream Deck app
              <span className="text-[11px]"> (com.ytmdesktop.streamdeck.streamDeckPlugin)</span>.
            </li>
            <li>
              Press <span className="text-fg">Connect Stream Deck</span> here. The plugin pairs by itself within a few seconds. No token to copy.
            </li>
            <li>
              Or press <span className="text-fg">Pair with YTM Desktop</span> in any key&apos;s settings in the Stream Deck app. A prompt appears here to approve it.
            </li>
          </ol>

          <div className="flex flex-wrap items-center gap-2">
            <Btn
              onClick={() => {
                setDownloadNote('Opening the download in your browser… double-click the file when it finishes.')
                void window.ytmd.plugins.runAction(plugin.id, 'download-plugin').catch(() => setDownloadNote('Could not open the browser. Get it from github.com/Sharkjpg/YTM/releases/latest.'))
              }}
              title="Downloads com.ytmdesktop.streamdeck.streamDeckPlugin from the latest GitHub release"
            >
              Download Stream Deck Plugin
            </Btn>
            <Btn active={armed} onClick={() => void window.ytmd.plugins.runAction(plugin.id, 'connect')} title="Lets the Stream Deck plugin pair for the next 2 minutes without a second prompt">
              {armed ? 'Waiting for Stream Deck…' : 'Connect Stream Deck'}
            </Btn>
            {confirming ? (
              <span className="flex items-center gap-2 rounded-md border border-red-500/40 px-2 py-1 text-[12px]">
                Disconnect every paired device?
                <Btn
                  danger
                  onClick={() => {
                    setConfirming(false)
                    void window.ytmd.plugins.runAction(plugin.id, 'regenerate')
                  }}
                >
                  Yes, regenerate
                </Btn>
                <Btn onClick={() => setConfirming(false)}>Cancel</Btn>
              </span>
            ) : (
              <Btn onClick={() => setConfirming(true)} title="Creates a new token. Paired devices are disconnected and must pair again (you approve once).">
                Regenerate token
              </Btn>
            )}
          </div>
          {downloadNote && (
            <p role="status" className="text-[12px] text-muted">
              {downloadNote}
            </p>
          )}
          {typeof plugin.status['address'] === 'string' && <p className="text-[11px] text-muted">Listening on {String(plugin.status['address'])} (this PC only).</p>}

          <details className="group rounded-lg border border-line">
            <summary className="cursor-pointer select-none px-3 py-2 text-muted hover:text-fg">Advanced / Manual token</summary>
            <div className="space-y-3 border-t border-line px-3 py-3">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <div className="text-fg">{field(plugin, 'requireToken')?.label ?? 'Require bearer token'}</div>
                  <div className="text-[11px] text-muted">{field(plugin, 'requireToken')?.description}</div>
                </div>
                <Switch checked={s['requireToken'] !== false} label="Require bearer token" onChange={(v) => commit({ requireToken: v })} />
              </div>
              <div className="flex items-center justify-between gap-3">
                <div className="text-fg">{portField?.label ?? 'Port'}</div>
                <input
                  type="number"
                  min={1024}
                  max={65535}
                  defaultValue={Number(s['port'])}
                  key={String(s['port'])}
                  aria-label="Port"
                  className="w-24 rounded-md border border-line bg-panel px-2 py-1 text-fg outline-none focus:border-accent"
                  onBlur={(e) => Number(e.target.value) !== s['port'] && commit({ port: Number(e.target.value) })}
                  onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
                />
              </div>
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="text-fg">Bearer token</div>
                  <div className="text-[11px] text-muted">For a client set up by hand (Stream Deck: Advanced / Manual token). Paired devices never need it.</div>
                </div>
                <div className="flex items-center gap-2">
                  <code className="max-w-[210px] truncate rounded bg-bg px-2 py-1 text-[11px] text-fg">{hasToken ? (shown ?? '\u2022'.repeat(20)) : 'not generated yet'}</code>
                  <button
                    type="button"
                    className="text-muted hover:text-fg"
                    disabled={!hasToken}
                    onClick={() => (shown === null ? void fetchToken().then(setShown) : setShown(null))}
                  >
                    {shown !== null ? 'Hide' : 'Show'}
                  </button>
                  <button
                    type="button"
                    className="text-muted hover:text-fg"
                    disabled={!hasToken}
                    onClick={() => {
                      void fetchToken()
                        .then((token) => navigator.clipboard.writeText(token))
                        .then(() => {
                          setCopied(true)
                          setTimeout(() => setCopied(false), 1500)
                        }, () => undefined)
                    }}
                  >
                    {copied ? 'Copied' : 'Copy'}
                  </button>
                </div>
              </div>
            </div>
          </details>
        </div>
      )}
    </section>
  )
}
