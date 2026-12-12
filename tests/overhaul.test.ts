import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ENHANCEMENTS_CSS } from '../src/plugins/enhancements/css'
import { PAGE_ACTIONS, parsePageAction } from '../src/plugins/enhancements/actions'
import { playerBarBridge } from '../src/plugins/enhancements/inject'
import { BAND_COUNT, EQ_PRESETS, MAX_GAIN, bandKeys, bandsOf, detectPreset, matchesPreset, presetPatch } from '../src/plugins/equalizer/presets'
import { buildDynamics, buildPlayback } from '../src/plugins/sound/config'
import { CATEGORIES, enabledCategories, hashPrefix, lookupUrl, mergeSegments, parseSegments, skipTarget } from '../src/plugins/sponsorblock/segments'
import { SETTINGS_VERSION, migrateSettings } from '../src/main/settings/migrate'
import { SettingsStore } from '../src/main/settings/store'
import { PAGE_EVENT_ACTION } from '../src/shared/constants'
import {
  PANELS,
  PLUGIN_TAB,
  SETTINGS_TABS,
  matchesQuery,
  normalizeQuery,
  pluginsForTab,
  resolveTabRequest,
  searchSettings,
  tabOfPlugin
} from '../src/shared/settings-schema'
import {
  APPEARANCE_DEFAULTS,
  buildBaseCss,
  buildFlags,
  buildVars,
  classifyGuideEntry,
  describeAudioFormat,
  resolveTheme,
  sanitizeAppearance
} from '../src/shared/themes'
import type { PluginInfo } from '../src/shared/types'

describe('theme modes and accent override', () => {
  it('maps each mode to its theme, and "custom" to the picked one', () => {
    expect(resolveTheme({ mode: 'album', theme: 'vinyl' }).id).toBe('ambient')
    expect(resolveTheme({ mode: 'oled', theme: 'vinyl' }).id).toBe('midnight')
    expect(resolveTheme({ mode: 'classic', theme: 'vinyl' }).id).toBe('classic')
    expect(resolveTheme({ mode: 'custom', theme: 'vinyl' }).id).toBe('vinyl')
    expect(resolveTheme({ mode: 'custom', theme: 'nope' }).id).toBe('midnight')
  })

  it('album mode follows the cover colors; an accent override wins over everything', () => {
    const ambient = { a: 'rgba(1,2,3,.4)', b: 'rgba(4,5,6,.4)', c: 'rgba(7,8,9,.4)', accent: '#112233' }
    const album = buildVars({ ...APPEARANCE_DEFAULTS, mode: 'album' }, ambient)
    expect(album['--ytm-accent']).toBe('#112233')
    expect(album['--ytmd-accent']).toBe('#112233')
    const forced = buildVars({ ...APPEARANCE_DEFAULTS, mode: 'album', accent: '#00ff88' }, ambient)
    expect(forced['--ytm-accent']).toBe('#00ff88')
    expect(forced['--ytm-glow']).toMatch(/^rgba\(0,255,136,/)
  })

  it('exposes the public --ytm-* variables and the font scale', () => {
    const vars = buildVars({ ...APPEARANCE_DEFAULTS, mode: 'oled', fontScale: 110 })
    expect(vars['--ytm-accent']).toMatch(/^#/)
    expect(vars['--ytm-glow']).toMatch(/^rgba\(/)
    expect(vars['--ytm-surface']).toBeTruthy()
    expect(vars['--ytmd-font-scale']).toBe('1.1')
  })

  it('OLED mode is true black, Classic keeps YouTube Music red', () => {
    expect(buildVars({ ...APPEARANCE_DEFAULTS, mode: 'oled' })['--ytmd-bg']).toBe('#000000')
    expect(buildVars({ ...APPEARANCE_DEFAULTS, mode: 'classic' })['--ytmd-accent']).toBe('#ff0000')
  })

  it('sanitizes the new settings (bad values fall back, never throw)', () => {
    const s = sanitizeAppearance({ mode: 'weird', accent: 'red', playerBar: 'x', fontScale: 500, hideUpgrade: 'yes', compactSidebar: true })
    expect(s.mode).toBe('custom')
    expect(s.accent).toBe('')
    expect(s.playerBar).toBe('glass')
    expect(s.fontScale).toBe(125)
    expect(s.hideUpgrade).toBe(false)
    expect(s.compactSidebar).toBe(true)
    expect(sanitizeAppearance({ accent: ' #AABBCC ' }).accent).toBe('#aabbcc')
    expect(sanitizeAppearance({ fontScale: 10 }).fontScale).toBe(90)
  })

  it('page flags only ever contain fixed tokens', () => {
    expect(buildFlags({ ...APPEARANCE_DEFAULTS, hideUpgrade: true, hidePodcasts: true, compactSidebar: true, playerBar: 'docked' })).toEqual({
      ytmdBar: 'docked',
      ytmdCompact: '1',
      ytmdScale: '',
      ytmdHide: 'upgrade podcasts'
    })
    expect(buildFlags({ ...APPEARANCE_DEFAULTS, fontScale: 110 }).ytmdScale).toBe('1')
    expect(buildFlags(APPEARANCE_DEFAULTS)).toEqual({ ytmdBar: 'glass', ytmdCompact: '0', ytmdScale: '', ytmdHide: '' })
  })

  it('base CSS carries the glass bar, scrub bar and declutter rules', () => {
    const css = buildBaseCss()
    expect(css).toContain('backdrop-filter: blur(min(var(--ytmd-glass-blur), 14px))')
    expect(css).toContain('#hover-time-info')
    expect(css).toContain('data-ytmd-hide~="explore"')
    expect(css).toContain('data-ytmd-compact')
    expect(css).toContain('html[data-ytmd-scale]') // font scaling is opt-in, never unconditional
    expect(css).not.toContain('\nhtml { font-size')
  })
})

describe('page helpers shipped into YouTube Music', () => {
  it('classifies sidebar entries from their endpoint, language independent', () => {
    const e = (id: string): string => JSON.stringify({ browseEndpoint: { browseId: id } })
    expect(classifyGuideEntry(e('FEmusic_home'))).toBe('home')
    expect(classifyGuideEntry(e('FEmusic_explore'))).toBe('explore')
    expect(classifyGuideEntry(e('FEmusic_library_landing'))).toBe('library')
    expect(classifyGuideEntry(e('FEmusic_non_music_audio'))).toBe('podcasts')
    expect(classifyGuideEntry(e('FEmusic_samples'))).toBe('samples')
    expect(classifyGuideEntry(JSON.stringify({ urlEndpoint: { url: 'https://music.youtube.com/music_premium' } }))).toBe('upgrade')
    expect(classifyGuideEntry('null')).toBe('')
    expect(classifyGuideEntry(undefined as unknown as string)).toBe('')
  })

  it('describes the audio format from the player stats string', () => {
    expect(describeAudioFormat('0 / opus (251)')).toBe('Opus 251 • ~160kbps')
    expect(describeAudioFormat('av01.0.01M.08 / mp4a.40.2 (140)')).toBe('AAC 140 • ~128kbps')
    expect(describeAudioFormat('0 / opus (999)')).toBe('Opus 999')
    expect(describeAudioFormat('')).toBe('')
    expect(describeAudioFormat('garbage')).toBe('')
  })

  it('classifier and format helper are self-contained (re-evaluate in an empty scope)', () => {
    for (const fn of [classifyGuideEntry, describeAudioFormat]) {
      const rebuilt = new Function(`return (${fn.toString()})`)() as (s: string) => string
      expect(typeof rebuilt('x')).toBe('string')
    }
  })

  it('the player bar bridge never uses innerHTML and relays on the whitelisted event', () => {
    const src = playerBarBridge.toString()
    expect(src).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/)
    expect(src).toMatch(new RegExp(`['"]${PAGE_EVENT_ACTION}['"]`))
  })

  it('enhancement CSS stays scoped to its own elements', () => {
    const css = ENHANCEMENTS_CSS.replace(/\/\*[\s\S]*?\*\//g, '')
    const preludes = [...css.matchAll(/([^{}]+)\{/g)].map((m) => m[1].trim()).filter((s) => !s.startsWith('@'))
    for (const prelude of preludes) {
      for (const part of prelude.split(',').map((p) => p.trim())) expect(part, part).toMatch(/^(\.ytmd-|#ytmd-|html\[data-ytmd-bar="docked"\] #ytmd-status|ytmusic-player-bar$)/)
    }
  })

  it('the only YouTube element the enhancement CSS touches is the bar container, and only for hit-testing and scroll containment', () => {
    const css = ENHANCEMENTS_CSS.replace(/\/\*[\s\S]*?\*\//g, '')
    const rule = /(?:^|\})\s*ytmusic-player-bar\s*\{([^}]*)\}/.exec(css)
    expect(rule).not.toBeNull()
    const props = rule![1].split(';').map((d) => d.split(':')[0].trim()).filter(Boolean)
    expect(props.sort()).toEqual(['overscroll-behavior', 'pointer-events'])
  })

  it('only whitelisted page actions are accepted', () => {
    for (const a of PAGE_ACTIONS) expect(parsePageAction(a)).toBe(a)
    for (const bad of ['', 'quit', 'mini-player ', 'MINI-PLAYER', 42, null, undefined, 'x'.repeat(40)]) expect(parsePageAction(bad)).toBeNull()
  })
})

describe('settings schema: categories and search', () => {
  const fake = (id: string, name: string, description = '', labels: string[] = []): PluginInfo => ({
    id,
    name,
    description,
    enabled: true,
    settings: {},
    status: {},
    fields: labels.map((label, i) => ({ type: 'boolean' as const, key: `k${i}`, label }))
  })

  it('has the eight categories, in order', () => {
    expect(SETTINGS_TABS.map((t) => t.id)).toEqual(['appearance', 'addons', 'playback', 'lyrics', 'devices', 'shortcuts', 'system', 'account'])
  })

  it('assigns every known plugin to a category that exists; unknown plugins land in "system"', () => {
    const ids = new Set(SETTINGS_TABS.map((t) => t.id))
    for (const tab of Object.values(PLUGIN_TAB)) expect(ids.has(tab)).toBe(true)
    expect(tabOfPlugin('equalizer')).toBe('playback')
    expect(tabOfPlugin('discord')).toBe('devices')
    expect(tabOfPlugin('tray')).toBe('system')
    expect(tabOfPlugin('totally-new')).toBe('system')
    for (const panel of PANELS) expect(ids.has(panel.tab)).toBe(true)
  })

  it('orders plugin cards and leaves the appearance plugin to its own panel', () => {
    const list = [fake('sleep-timer', 'Sleep'), fake('equalizer', 'EQ'), fake('sound', 'Sound'), fake('appearance', 'A'), fake('lyrics', 'L')]
    expect(pluginsForTab(list, 'playback').map((p) => p.id)).toEqual(['sound', 'equalizer', 'sleep-timer'])
    expect(pluginsForTab(list, 'appearance')).toEqual([])
    expect(pluginsForTab(list, 'lyrics').map((p) => p.id)).toEqual(['lyrics'])
  })

  it('search is accent-insensitive, case-insensitive and needs every term', () => {
    expect(normalizeQuery('  Équalizer   BASS ')).toBe('equalizer bass')
    expect(matchesQuery('10-band equalizer with bass boost', 'bass EQUALIZER')).toBe(true)
    expect(matchesQuery('10-band equalizer', 'bass equalizer')).toBe(false)
    expect(matchesQuery('anything', '   ')).toBe(true)
  })

  it('finds plugins by name, description and field label, and counts hits per category', () => {
    const list = [
      fake('equalizer', 'Equalizer', '10-band equalizer', ['Bass boost']),
      fake('sound', 'Sound & Playback', 'normalizer', ['Playback speed']),
      fake('discord', 'Discord Rich Presence', 'show what you listen to', [])
    ]
    const bass = searchSettings(list, 'bass')
    expect(bass.plugins.map((p) => p.id)).toEqual(['equalizer'])
    expect(bass.counts.playback).toBe(1)
    const speed = searchSettings(list, 'speed')
    expect(speed.plugins.map((p) => p.id)).toEqual(['sound'])
    expect(searchSettings(list, 'discord').counts.devices).toBe(1)
    expect(searchSettings(list, 'zzzz').plugins).toEqual([])
    // panels are searchable too
    expect(searchSettings(list, 'oled').panels.map((p) => p.id)).toContain('theme')
    expect(searchSettings(list, 'cookie').panels.map((p) => p.id)).toContain('signin')
  })

  it('resolves tab requests from main, including legacy names', () => {
    expect(resolveTabRequest('general-signin')).toEqual({ tab: 'account', signIn: true })
    expect(resolveTabRequest('plugins')).toEqual({ tab: 'playback', signIn: false })
    expect(resolveTabRequest('general')).toEqual({ tab: 'system', signIn: false })
    expect(resolveTabRequest('devices')).toEqual({ tab: 'devices', signIn: false })
    expect(resolveTabRequest('bogus')).toBeNull()
    expect(resolveTabRequest(null)).toBeNull()
  })
})

describe('settings migration', () => {
  it('upgrades a v1 file: adds the version and the theme mode', () => {
    const { settings, changed } = migrateSettings({
      general: { launchAtLogin: true },
      plugins: { appearance: { enabled: true, settings: { theme: 'ambient' } }, lyrics: { settings: { cinema: true } } }
    })
    expect(changed).toBe(true)
    expect(settings.version).toBe(SETTINGS_VERSION)
    expect(settings.plugins.appearance.settings?.mode).toBe('album')
    expect(settings.plugins.lyrics.settings).toEqual({ cinema: true })
    expect(settings.general).toEqual({ launchAtLogin: true })
    expect(migrateSettings({ plugins: { appearance: { settings: { theme: 'vinyl' } } } }).settings.plugins.appearance.settings?.mode).toBe('custom')
  })

  it('never overwrites a mode the user already has, and is a no-op on current files', () => {
    const v1 = migrateSettings({ plugins: { appearance: { settings: { theme: 'ambient', mode: 'oled' } } } })
    expect(v1.settings.plugins.appearance.settings?.mode).toBe('oled')
    const again = migrateSettings(v1.settings)
    expect(again.changed).toBe(false)
    expect(again.settings).toEqual(v1.settings)
  })

  it('survives garbage and drops non-primitive values', () => {
    for (const junk of [null, 'x', 42, [], { plugins: 'no' }, { plugins: { a: 5, b: { settings: 'no' } } }]) {
      const { settings } = migrateSettings(junk)
      expect(settings.version).toBe(SETTINGS_VERSION)
      expect(typeof settings.plugins).toBe('object')
    }
    const { settings, changed } = migrateSettings({ version: 2, plugins: { x: { settings: { ok: 1, bad: { a: 1 }, list: [1] } } } })
    expect(settings.plugins.x.settings).toEqual({ ok: 1 })
    expect(changed).toBe(true)
  })

  describe('SettingsStore', () => {
    const dirs: string[] = []
    afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })))
    const file = (): string => {
      const d = mkdtempSync(join(tmpdir(), 'ytmd-settings-'))
      dirs.push(d)
      return join(d, 'settings.json')
    }

    it('migrates on load and persists the upgrade', async () => {
      const f = file()
      writeFileSync(f, JSON.stringify({ general: { mediaKeys: 'global' }, plugins: { appearance: { enabled: true, settings: { theme: 'ambient' } } } }))
      const store = new SettingsStore(f)
      expect(store.getPlugin('appearance').settings?.mode).toBe('album')
      expect(store.getGeneral().mediaKeys).toBe('global')
      await new Promise((r) => setTimeout(r, 30))
      const onDisk = JSON.parse(readFileSync(f, 'utf8'))
      expect(onDisk.version).toBe(SETTINGS_VERSION)
      expect(onDisk.plugins.appearance.settings.mode).toBe('album')
    })

    it('starts fresh (current version) when the file is missing or corrupt', async () => {
      const f = file()
      expect(new SettingsStore(f).getGeneral().checkForUpdates).toBe(true)
      writeFileSync(f, '{broken')
      const s = new SettingsStore(f)
      s.setPlugin('x', { enabled: true })
      await s.flush()
      expect(JSON.parse(readFileSync(f, 'utf8')).version).toBe(SETTINGS_VERSION)
    })
  })
})

describe('equalizer presets', () => {
  it('ships the requested presets, each with 10 bands inside +-12 dB', () => {
    for (const id of ['flat', 'bass-boost', 'electronic', 'hip-hop', 'vocal', 'late-night']) expect(EQ_PRESETS[id], id).toBeTruthy()
    for (const [id, p] of Object.entries(EQ_PRESETS)) {
      expect(p.bands, id).toHaveLength(BAND_COUNT)
      expect(p.bands.every((g) => Math.abs(g) <= MAX_GAIN), id).toBe(true)
      expect(Math.abs(p.bass), id).toBeLessThanOrEqual(MAX_GAIN)
    }
    expect(EQ_PRESETS.flat.bands.every((g) => g === 0)).toBe(true)
    expect(EQ_PRESETS['bass-boost'].bands[0]).toBeGreaterThan(0)
    expect(EQ_PRESETS['late-night'].bands[9]).toBeLessThan(0)
  })

  it('applies a preset as a settings patch and detects it again', () => {
    const patch = presetPatch('hip-hop')!
    expect(Object.keys(patch)).toEqual(['bassBoost', ...bandKeys])
    expect(detectPreset(patch)).toBe('hip-hop')
    expect(matchesPreset(patch, EQ_PRESETS['hip-hop'])).toBe(true)
    expect(detectPreset({ ...patch, band3: 7 })).toBe('custom')
    expect(presetPatch('custom')).toBeNull()
    expect(presetPatch('nope')).toBeNull()
  })

  it('bandsOf tolerates missing / invalid / out-of-range values', () => {
    expect(bandsOf({})).toEqual(Array(BAND_COUNT).fill(0))
    expect(bandsOf({ band0: 99, band1: -99, band2: 'x', band3: 2.5 }).slice(0, 4)).toEqual([12, -12, 0, 2.5])
  })
})

describe('sound config', () => {
  it('builds dynamics from settings with clamping', () => {
    expect(buildDynamics({ normalize: true, fadeSeconds: 4 })).toEqual({ normalize: true, fadeSeconds: 4 })
    expect(buildDynamics({ normalize: 'yes', fadeSeconds: 99 })).toEqual({ normalize: false, fadeSeconds: 10 })
    expect(buildDynamics({ fadeSeconds: -3 })).toEqual({ normalize: false, fadeSeconds: 0 })
    expect(buildDynamics({ fadeSeconds: 'x' })).toEqual({ normalize: false, fadeSeconds: 0 })
  })

  it('speed 1.0 leaves YouTube Music alone; others are clamped to 0.5x - 2x', () => {
    expect(buildPlayback({ speed: 1 })).toEqual({ rate: 1, keepPitch: true, active: false })
    expect(buildPlayback({ speed: 1.25, keepPitch: false })).toEqual({ rate: 1.25, keepPitch: false, active: true })
    expect(buildPlayback({ speed: 9 }).rate).toBe(2)
    expect(buildPlayback({ speed: 0.01 }).rate).toBe(0.5)
    expect(buildPlayback({ speed: 'fast' }).rate).toBe(1)
  })
})

describe('SponsorBlock helpers', () => {
  it('hashes the video id and only ever uses a 4 character prefix', () => {
    const full = createHash('sha256').update('dQw4w9WgXcQ').digest('hex')
    expect(hashPrefix('dQw4w9WgXcQ')).toBe(full.slice(0, 4))
    expect(hashPrefix('dQw4w9WgXcQ')).toMatch(/^[0-9a-f]{4}$/)
    const url = lookupUrl('dQw4w9WgXcQ', ['music_offtopic'])
    expect(url.startsWith(`https://sponsor.ajay.app/api/skipSegments/${full.slice(0, 4)}?`)).toBe(true)
    expect(url).not.toContain('dQw4w9WgXcQ')
    expect(new URL(url).searchParams.get('categories')).toBe('["music_offtopic"]')
  })

  it('maps enabled toggles to categories', () => {
    expect(enabledCategories({ nonMusic: true })).toEqual(['music_offtopic'])
    expect(enabledCategories({ nonMusic: true, intro: true, outro: false, sponsor: true })).toEqual(['music_offtopic', 'intro', 'sponsor'])
    expect(enabledCategories({})).toEqual([])
    expect(CATEGORIES.nonMusic).toBe('music_offtopic')
  })

  const response = [
    { videoID: 'other', segments: [{ segment: [1, 9], category: 'music_offtopic', actionType: 'skip' }] },
    {
      videoID: 'abc',
      segments: [
        { segment: [30, 45], category: 'music_offtopic', actionType: 'skip' },
        { segment: [44.9, 60], category: 'music_offtopic', actionType: 'skip' },
        { segment: [100, 100.2], category: 'music_offtopic', actionType: 'skip' }, // too short
        { segment: [120, 130], category: 'sponsor', actionType: 'skip' }, // category not enabled
        { segment: [140, 150], category: 'music_offtopic', actionType: 'mute' }, // not a skip
        { segment: ['a', 5], category: 'music_offtopic' }, // junk
        { segment: [10, 5], category: 'music_offtopic' } // backwards
      ]
    }
  ]

  it('keeps only this video\'s valid, enabled skip segments and merges overlaps', () => {
    expect(parseSegments(response, 'abc', ['music_offtopic'])).toEqual([{ start: 30, end: 60, category: 'music_offtopic' }])
    expect(parseSegments(response, 'abc', ['music_offtopic', 'sponsor']).map((s) => s.start)).toEqual([30, 120])
    expect(parseSegments(response, 'nope', ['music_offtopic'])).toEqual([])
  })

  it('is safe on hostile responses and clips segments to the track length', () => {
    for (const junk of [null, 'x', 5, {}, [null, 5, 'x', { videoID: 'abc' }, { videoID: 'abc', segments: 'no' }]]) expect(parseSegments(junk, 'abc', ['music_offtopic'])).toEqual([])
    expect(parseSegments(response, 'abc', ['music_offtopic'], 50)).toEqual([{ start: 30, end: 50, category: 'music_offtopic' }])
    expect(parseSegments(response, 'abc', ['music_offtopic'], 20)).toEqual([])
  })

  it('merges touching segments', () => {
    expect(mergeSegments([{ start: 10, end: 20, category: 'a' }, { start: 20.1, end: 30, category: 'b' }, { start: 50, end: 60, category: 'a' }]).map((s) => [s.start, s.end])).toEqual([
      [10, 30],
      [50, 60]
    ])
  })

  it('decides when and where to skip', () => {
    const segs = [{ start: 30, end: 60, category: 'music_offtopic' }]
    expect(skipTarget(segs, 10)).toBeNull()
    expect(skipTarget(segs, 29.9)).toBeNull() // before the lead-in window
    expect(skipTarget(segs, 29.96)).toBe(60) // 50 ms lead-in
    expect(skipTarget(segs, 45)).toBe(60)
    expect(skipTarget(segs, 59.9)).toBeNull() // about to end anyway
    expect(skipTarget(segs, 61)).toBeNull()
    expect(skipTarget(segs, 45, 50)).toBe(49.8) // never seek past the end of the track
    expect(skipTarget([], 45)).toBeNull()
  })
})

describe('"Are you still listening?" dismisser', () => {
  it('presses the keep-going button, never No / Stop', async () => {
    const { pickConfirmIndex } = await import('../src/plugins/playback-polish/dismiss')
    expect(pickConfirmIndex(['No', 'Yes'])).toBe(1)
    expect(pickConfirmIndex(['Stop', 'Continue watching'])).toBe(1)
    expect(pickConfirmIndex(['Keep listening'])).toBe(0)
    expect(pickConfirmIndex(['Yes, I am still here', 'No thanks'])).toBe(0)
    expect(pickConfirmIndex(['Cancel', 'Dismiss'])).toBe(-1)
    expect(pickConfirmIndex([])).toBe(-1)
    expect(pickConfirmIndex([undefined as unknown as string, 'resume'])).toBe(1)
  })

  it('is self-contained so it can be serialized into the page', async () => {
    const { pickConfirmIndex } = await import('../src/plugins/playback-polish/dismiss')
    const rebuilt = new Function(`return (${pickConfirmIndex.toString()})`)() as (l: string[]) => number
    expect(rebuilt(['No', 'Yes'])).toBe(1)
  })
})
