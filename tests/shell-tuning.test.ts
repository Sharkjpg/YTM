import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { PluginManager } from '../src/plugins/manager'
import type { AppServices, PluginDefinition } from '../src/plugins/types'
import { SettingsStore } from '../src/main/settings/store'
import { builtinPlugins } from '../src/plugins/registry'

describe('shell tuning settings', () => {
  it('an old settings file without the new switches gets both on (the previous behaviour)', () => {
    const f = join(mkdtempSync(join(tmpdir(), 'ytmd-')), 'settings.json')
    writeFileSync(f, JSON.stringify({ version: 2, general: { mediaKeys: 'native', launchAtLogin: false, checkForUpdates: true }, plugins: {} }))
    const g = new SettingsStore(f).getGeneral()
    expect(g.hardwareAcceleration).toBe(true)
    expect(g.blockTelemetry).toBe(true)
  })

  it('a file saved with a UTF-8 byte-order mark is read normally and nothing is lost', () => {
    const f = join(mkdtempSync(join(tmpdir(), 'ytmd-')), 'settings.json')
    const body = { version: 2, general: { mediaKeys: 'global' }, plugins: { appearance: { settings: { theme: 'obsidian', accent: '#9a238a' } } } }
    writeFileSync(f, '﻿' + JSON.stringify(body))
    const store = new SettingsStore(f)
    expect(store.getGeneral().mediaKeys).toBe('global')
    expect(store.getPlugin('appearance').settings?.accent).toBe('#9a238a')
  })

  it('an unreadable file starts fresh but is kept as settings.unreadable.json, not overwritten', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ytmd-'))
    const f = join(dir, 'settings.json')
    writeFileSync(f, '{broken json with my precious theme')
    const store = new SettingsStore(f)
    expect(store.getGeneral().blockTelemetry).toBe(true)
    await store.flush()
    expect(readFileSync(join(dir, 'settings.unreadable.json'), 'utf8')).toBe('{broken json with my precious theme')
    expect(existsSync(f)).toBe(true)
  })

  it('a stored choice is kept', () => {
    const f = join(mkdtempSync(join(tmpdir(), 'ytmd-')), 'settings.json')
    writeFileSync(f, JSON.stringify({ version: 2, general: { hardwareAcceleration: false, blockTelemetry: false }, plugins: {} }))
    const g = new SettingsStore(f).getGeneral()
    expect(g.hardwareAcceleration).toBe(false)
    expect(g.blockTelemetry).toBe(false)
  })
})

describe('deferred plugin start', () => {
  const plugin = (id: string, deferStart: boolean, started: string[]): PluginDefinition => ({
    id,
    name: id,
    description: '',
    defaultEnabled: true,
    deferStart,
    defaults: {},
    fields: [],
    start: () => void started.push(id)
  })
  const services = (): AppServices =>
    ({
      settings: { getPlugin: () => ({}), setPlugin: vi.fn(), getGeneral: () => ({}) },
      commands: { register: () => () => undefined }
    }) as unknown as AppServices

  it('startAll skips deferred plugins; startDeferred starts them, once', async () => {
    const started: string[] = []
    const m = new PluginManager(services(), [plugin('a', false, started), plugin('b', true, started), plugin('c', false, started)])
    await m.startAll()
    expect(started).toEqual(['a', 'c'])
    await m.startDeferred()
    await m.startDeferred() // a second call must not start it again
    expect(started).toEqual(['a', 'c', 'b'])
  })

  it('an unchanged plugin status is not re-sent to the windows', async () => {
    let publish: ((s: Record<string, string | number | boolean>) => void) | null = null
    const def: PluginDefinition = { ...plugin('s', false, []), start: (ctx) => void (publish = ctx.setStatus) }
    const m = new PluginManager(services(), [def])
    await m.startAll()
    const seen: unknown[] = []
    m.onChanged((list) => seen.push(list[0].status))
    publish!({ state: 'Waiting', tone: 'warn' })
    publish!({ state: 'Waiting', tone: 'warn' })
    publish!({ state: 'Connected', tone: 'ok' })
    publish!({ state: 'Connected', tone: 'ok' })
    expect(seen).toEqual([
      { state: 'Waiting', tone: 'warn' },
      { state: 'Connected', tone: 'ok' }
    ])
  })

  it('only the integrations that are not needed for the first paint are deferred', () => {
    const deferred = builtinPlugins.filter((p) => p.deferStart).map((p) => p.id).sort()
    expect(deferred).toEqual(['discord', 'listening-stats', 'scrobbler', 'stream-deck-api'])
  })
})
