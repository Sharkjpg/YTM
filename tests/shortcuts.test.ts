import { describe, expect, it, vi } from 'vitest'
import {
  accelKey,
  acceleratorFromKey,
  normalizeAccelerator,
  normalizeAppAccelerator,
  planAppShortcuts
} from '../src/shared/accelerators'
import { PANEL_PLUGINS, pluginsForTab, searchSettings } from '../src/shared/settings-schema'
import { APP_SHORTCUTS, GLOBAL_SHORTCUTS, defaultsOf } from '../src/shared/shortcuts'
import { planHotkeys } from '../src/plugins/hotkeys/accelerators'
import { appShortcutsPlugin } from '../src/plugins/app-shortcuts'
import { hotkeysPlugin } from '../src/plugins/hotkeys'
import type { PluginContext } from '../src/plugins/types'

const key = (code: string, mods: Partial<Record<'ctrl' | 'alt' | 'shift' | 'meta', boolean>> = {}) =>
  acceleratorFromKey({ code, ctrl: false, alt: false, shift: false, meta: false, ...mods })

describe('recording a key press', () => {
  it('turns key events into canonical accelerators, layout independent', () => {
    expect(key('Space', { ctrl: true, alt: true })).toBe('Ctrl+Alt+Space')
    expect(key('KeyM')).toBe('M')
    expect(key('KeyL', { ctrl: true, alt: true })).toBe('Ctrl+Alt+L')
    expect(key('Digit5', { shift: true })).toBe('Shift+5')
    expect(key('ArrowLeft', { shift: true })).toBe('Shift+Left')
    expect(key('F11')).toBe('F11')
    expect(key('F24', { alt: true })).toBe('Alt+F24')
    expect(key('MediaPlayPause')).toBe('MediaPlayPause')
    expect(key('KeyK', { meta: true })).toBe('Super+K')
    expect(key('Numpad7')).toBe('7')
  })

  it('returns null while only modifiers are held, and for keys with no accelerator name', () => {
    for (const code of ['ControlLeft', 'AltRight', 'ShiftLeft', 'MetaLeft', 'CapsLock', 'ContextMenu', 'Unidentified']) expect(key(code), code).toBeNull()
  })

  it('what the recorder produces is always accepted by the matching normalizer', () => {
    const modifierSets = [{}, { ctrl: true }, { alt: true }, { ctrl: true, alt: true }, { shift: true }, { ctrl: true, shift: true }, { meta: true }]
    const codes = ['KeyA', 'KeyZ', 'Digit0', 'Space', 'ArrowUp', 'Enter', 'F1', 'F12', 'Home', 'PageDown', 'Minus', 'Backslash', 'Comma', 'MediaTrackNext']
    for (const mods of modifierSets) {
      for (const code of codes) {
        const accel = key(code, mods)!
        expect(normalizeAppAccelerator(accel), accel).not.toBeNull()
        const hasModifier = Object.entries(mods).some(([k, v]) => v && k !== 'shift')
        const isMedia = code.startsWith('Media')
        const isFunction = /^F\d+$/.test(code)
        if (hasModifier || isMedia || isFunction) expect(normalizeAccelerator(accel), accel).not.toBeNull()
        else if (!Object.values(mods).some(Boolean)) expect(normalizeAccelerator(accel), `${accel} must be refused as a global hotkey`).toBeNull()
      }
    }
  })
})

describe('global vs in-app rules', () => {
  it('a global hotkey needs a modifier; an in-app shortcut may be a bare key', () => {
    expect(normalizeAccelerator('M')).toBeNull()
    expect(normalizeAccelerator('f7')).toBe('F7')
    expect(normalizeAccelerator('F8')).toBe('F8')
    expect(normalizeAccelerator('F24')).toBe('F24')
    expect(normalizeAccelerator('F25')).toBeNull()
    expect(normalizeAccelerator('Shift+F7')).toBe('Shift+F7')
    expect(normalizeAccelerator('Shift+M')).toBe('Shift+M')
    expect(normalizeAppAccelerator('m')).toBe('M')
    expect(normalizeAppAccelerator('space')).toBe('Space')
    expect(normalizeAppAccelerator('Shift+Left')).toBe('Shift+Left')
    expect(normalizeAppAccelerator('Ctrl')).toBeNull()
    expect(normalizeAppAccelerator('M+N')).toBeNull()
    expect(normalizeAppAccelerator('')).toBeNull()
    expect(normalizeAppAccelerator('+')).toBeNull()
    expect(normalizeAppAccelerator(42)).toBeNull()
    expect(normalizeAppAccelerator('x'.repeat(200))).toBeNull()
  })

  it('every default is valid in its own scope and unique within it', () => {
    const global = planHotkeys(defaultsOf(GLOBAL_SHORTCUTS), GLOBAL_SHORTCUTS.map((d) => d.id))
    expect(global.problems).toEqual({})
    expect(Object.keys(global.register)).toHaveLength(GLOBAL_SHORTCUTS.length)
    const app = planAppShortcuts(defaultsOf(APP_SHORTCUTS), APP_SHORTCUTS.map((d) => d.id))
    expect(app.problems).toEqual({})
    // unbound-by-default entries are simply absent
    expect(Object.keys(app.bindings)).toEqual(APP_SHORTCUTS.filter((d) => d.default).map((d) => d.id))
  })

  it('no default global hotkey is a plain key or Ctrl+K (it would break every other program)', () => {
    for (const d of GLOBAL_SHORTCUTS) {
      expect(d.default, d.id).toMatch(/\+/)
      expect(accelKey(d.default)).not.toBe('ctrl+k')
    }
  })

  it('reports duplicates and invalid entries instead of binding them', () => {
    const plan = planAppShortcuts({ playPause: 'M', mute: 'm', seekBack: 'banana+x', seekForward: '' }, ['playPause', 'mute', 'seekBack', 'seekForward'])
    expect(plan.bindings).toEqual({ playPause: 'M' })
    expect(plan.problems['mute']).toContain('already used for playPause')
    expect(plan.problems['seekBack']).toContain('not a valid shortcut')
    expect(plan.problems['seekForward']).toBeUndefined()
  })
})

describe('settings tab wiring', () => {
  it('the shortcut plugins get a dedicated panel, not generic cards', () => {
    expect(PANEL_PLUGINS.has('hotkeys') && PANEL_PLUGINS.has('app-shortcuts')).toBe(true)
    const list = [{ id: 'hotkeys' }, { id: 'app-shortcuts' }] as { id: string }[]
    expect(pluginsForTab(list, 'shortcuts')).toEqual([])
    const found = searchSettings([] as never[], 'record hotkey')
    expect(found.panels.map((p) => p.id)).toContain('shortcuts')
  })
})

// ---------------------------------------------------------------------------- the plugins themselves
function fakeCtx(settings: Record<string, unknown>) {
  const handlers: ((input: unknown) => boolean)[] = []
  const calls: string[] = []
  let status: Record<string, unknown> = {}
  const state = { hasTrack: true, currentTime: 100, duration: 200 }
  const provider = {
    togglePlay: vi.fn(async () => void calls.push('toggle')),
    toggleMute: vi.fn(async () => void calls.push('mute')),
    seek: vi.fn(async (t: number) => void calls.push(`seek:${t}`)),
    next: vi.fn(async () => void calls.push('next')),
    previous: vi.fn(async () => undefined)
  }
  const windows = {
    ytmEditing: false,
    lyricsEnabled: true,
    addKeyHandler: (h: (input: unknown) => boolean) => {
      handlers.push(h)
      return () => void handlers.splice(handlers.indexOf(h), 1)
    },
    togglePopover: (k: string) => void calls.push(`popover:${k}`),
    toggleLyrics: () => void calls.push('lyrics'),
    ytmContents: () => null
  }
  const ctx = {
    services: { windows, providers: { active: () => provider }, store: { getState: () => state } },
    settings: { get: () => settings, set: vi.fn(), onChange: vi.fn() },
    setStatus: (s: Record<string, unknown>) => void (status = s),
    registerCommands: vi.fn(),
    onAction: vi.fn(),
    log: vi.fn()
  } as unknown as PluginContext
  const press = (code: string, mods: Record<string, boolean> = {}, extra: Record<string, unknown> = {}) =>
    handlers.some((h) => h({ type: 'keyDown', code, control: false, alt: false, shift: false, meta: false, isAutoRepeat: false, ...mods, ...extra }))
  return { ctx, calls, press, status: () => status, windows, handlers }
}

describe('in-app shortcuts plugin', () => {
  const defaults = defaultsOf(APP_SHORTCUTS)

  it('acts on the configured keys, and only on those', () => {
    const t = fakeCtx(defaults)
    void appShortcutsPlugin.start(t.ctx)
    expect(t.press('Space')).toBe(true)
    expect(t.press('KeyM')).toBe(true)
    expect(t.press('KeyE')).toBe(true)
    expect(t.press('KeyL')).toBe(true)
    expect(t.press('ArrowRight', { shift: true })).toBe(true)
    expect(t.calls).toEqual(['toggle', 'mute', 'popover:eq', 'lyrics', 'seek:110'])
    expect(t.press('KeyQ')).toBe(false) // unbound: the page keeps it
    expect(t.press('ArrowRight')).toBe(false) // modifiers must match exactly
    expect(t.press('KeyM', { control: true })).toBe(false)
  })

  it('never fires while a text field has focus', () => {
    const t = fakeCtx(defaults)
    void appShortcutsPlugin.start(t.ctx)
    t.windows.ytmEditing = true
    expect(t.press('Space')).toBe(false)
    expect(t.press('KeyM')).toBe(false)
    expect(t.calls).toEqual([])
  })

  it('a held key repeats only for seeking, so Space does not toggle playback over and over', () => {
    const t = fakeCtx(defaults)
    void appShortcutsPlugin.start(t.ctx)
    t.press('Space', {}, { isAutoRepeat: true })
    t.press('KeyM', {}, { isAutoRepeat: true })
    t.press('ArrowLeft', { shift: true }, { isAutoRepeat: true })
    expect(t.calls).toEqual(['seek:90'])
  })

  it('leaves L and F11 to the page when the lyrics plugin is off', () => {
    const t = fakeCtx(defaults)
    t.windows.lyricsEnabled = false
    void appShortcutsPlugin.start(t.ctx)
    expect(t.press('KeyL')).toBe(false)
    expect(t.press('F11')).toBe(false)
  })

  it('honours a rebound key, drops cleared ones, and reports conflicts in its status', () => {
    const t = fakeCtx({ ...defaults, mute: 'J', playPause: '', seekBack: 'J' })
    void appShortcutsPlugin.start(t.ctx)
    expect(t.press('KeyJ')).toBe(true)
    expect(t.calls).toEqual(['seek:90']) // the first action in the list keeps a contested key
    expect(t.press('Space')).toBe(false) // cleared = unbound
    expect(JSON.parse(String(t.status()['problems']))).toHaveProperty('mute') // the later one is reported, not silently dropped
  })

  it('unsubscribes its key handler when stopped', async () => {
    const t = fakeCtx(defaults)
    const dispose = (await appShortcutsPlugin.start(t.ctx)) as () => void
    dispose()
    expect(t.handlers).toHaveLength(0)
  })
})

describe('global hotkeys plugin', () => {
  it('exposes every action the Settings tab lists, with the documented defaults', () => {
    expect(Object.keys(hotkeysPlugin.defaults)).toEqual(GLOBAL_SHORTCUTS.map((d) => d.id))
    expect(hotkeysPlugin.defaults['volumeUp']).toBe('Ctrl+Alt+Up')
    expect(hotkeysPlugin.fields).toEqual([]) // edited by the click-to-record tab
  })
})
