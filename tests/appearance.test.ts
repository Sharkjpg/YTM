import { describe, expect, it } from 'vitest'
import { dominantColors, paletteToAmbient } from '../src/plugins/appearance/palette'
import { sniffImageType } from '../src/plugins/appearance/images'
import {
  APPEARANCE_DEFAULTS,
  GRADIENTS,
  MAX_CUSTOM_CSS,
  THEMES,
  buildBaseCss,
  buildVars,
  sanitizeAppearance,
  toRendererVars
} from '../src/shared/themes'

describe('sanitizeAppearance (theme / background settings sanitizer)', () => {
  it('returns defaults for garbage', () => {
    expect(sanitizeAppearance({})).toEqual(APPEARANCE_DEFAULTS)
    expect(sanitizeAppearance({ theme: {}, background: 7, gradient: null, blur: 'x', dim: NaN })).toEqual(APPEARANCE_DEFAULTS)
  })

  it('falls back for unknown ids and clamps numbers', () => {
    const s = sanitizeAppearance({ theme: 'nope', background: 'video', gradient: 'nope', blur: 999, dim: -5, glass: 500 })
    expect(s.theme).toBe(APPEARANCE_DEFAULTS.theme)
    expect(s.background).toBe('theme')
    expect(s.gradient).toBe(APPEARANCE_DEFAULTS.gradient)
    expect(s.blur).toBe(40)
    expect(s.dim).toBe(0)
    expect(s.glass).toBe(100)
    expect(sanitizeAppearance({ dim: 500 }).dim).toBe(90)
  })

  it('only accepts a bare, safe image file name', () => {
    for (const bad of ['..\\..\\evil.png', '../evil.png', 'C:\\x.png', 'a/b.png', '.hidden.png', 'a\u0000.png', '', 'x'.repeat(200), 'a|b.png', 5]) {
      expect(sanitizeAppearance({ imageFile: bad }).imageFile).toBe('')
    }
    expect(sanitizeAppearance({ imageFile: 'lz3k1-my photo.png' }).imageFile).toBe('lz3k1-my photo.png')
  })

  it('caps custom CSS length', () => {
    expect(sanitizeAppearance({ customCss: 'a'.repeat(MAX_CUSTOM_CSS + 500) }).customCss.length).toBe(MAX_CUSTOM_CSS)
    expect(sanitizeAppearance({ customCss: 42 }).customCss).toBe('')
  })
})

describe('themes', () => {
  it('ships the curated themes (plus the Classic YTM Dark palette)', () => {
    expect(THEMES.map((t) => t.id)).toEqual(['midnight', 'obsidian', 'synthwave', 'vinyl', 'ambient', 'classic'])
    expect(THEMES.find((t) => t.id === 'midnight')!.bg).toBe('#000000')
    expect(THEMES.find((t) => t.id === 'midnight')!.surface).toBe('#0a0a0a')
    expect(THEMES.filter((t) => t.ambient).map((t) => t.id)).toEqual(['ambient'])
  })

  it('builds only --ytmd-* / --ytm-* variables for the page and maps them for our windows', () => {
    for (const t of THEMES) {
      const vars = buildVars({ ...APPEARANCE_DEFAULTS, theme: t.id })
      expect(Object.keys(vars).every((k) => /^--ytmd?-[a-z0-9-]+$/.test(k))).toBe(true)
      const r = toRendererVars(vars)
      expect(Object.keys(r).every((k) => /^--ytmd-[a-z0-9-]+$/.test(k))).toBe(true)
      expect(Object.values(r).every((v) => typeof v === 'string' && v.length > 0)).toBe(true)
    }
  })

  it('exposes the ten unified tokens, for every theme, to both the page and our own windows', () => {
    const TOKENS = [
      '--ytmd-bg-base',
      '--ytmd-bg-surface',
      '--ytmd-bg-elevated',
      '--ytmd-bg-gradient',
      '--ytmd-accent',
      '--ytmd-accent-soft',
      '--ytmd-accent-glow',
      '--ytmd-border',
      '--ytmd-text-primary',
      '--ytmd-text-muted'
    ]
    for (const t of THEMES) {
      const vars = buildVars({ ...APPEARANCE_DEFAULTS, theme: t.id })
      const r = toRendererVars(vars)
      for (const k of TOKENS) {
        expect(vars[k], `${t.id} ${k}`).toBeTruthy()
        expect(r[k], `${t.id} renderer ${k}`).toBe(vars[k])
      }
      expect(vars['--ytmd-bg-base']).toBe(t.bg)
      expect(vars['--ytmd-text-primary']).toBe(t.fg)
    }
    // legacy names stay as aliases of the tokens
    const v = buildVars(APPEARANCE_DEFAULTS)
    expect(v['--ytmd-bg']).toBe(v['--ytmd-bg-base'])
    expect(v['--ytmd-fg']).toBe(v['--ytmd-text-primary'])
    expect(v['--ytm-accent']).toBe(v['--ytmd-accent'])
  })

  it('accent-soft and accent-glow follow the accent override', () => {
    const v = buildVars({ ...APPEARANCE_DEFAULTS, accent: '#00ff88' })
    expect(v['--ytmd-accent']).toBe('#00ff88')
    expect(v['--ytmd-accent-soft']).toBe('rgba(0,255,136,0.16)')
    expect(v['--ytmd-accent-glow']).toBe('rgba(0,255,136,0.35)')
  })

  it('slider values drive blur, dim and glass', () => {
    const lo = buildVars({ ...APPEARANCE_DEFAULTS, blur: 0, dim: 0, glass: 0 })
    const hi = buildVars({ ...APPEARANCE_DEFAULTS, blur: 40, dim: 90, glass: 100 })
    expect(lo['--ytmd-blur']).toBe('0px')
    expect(hi['--ytmd-blur']).toBe('40px')
    expect(lo['--ytmd-dim']).toBe('0')
    expect(hi['--ytmd-dim']).toBe('0.9')
    const alpha = (v: Record<string, string>): number => Number(/,([0-9.]+)\)$/.exec(v['--ytmd-surface-glass'])![1])
    expect(alpha(lo)).toBe(1)
    expect(alpha(hi)).toBeLessThan(0.25)
  })

  it('animated gradients only run the animation when selected', () => {
    expect(buildVars({ ...APPEARANCE_DEFAULTS, background: 'gradient', gradient: 'aurora' })['--ytmd-animate']).toBe('running')
    expect(buildVars({ ...APPEARANCE_DEFAULTS, background: 'gradient', gradient: 'graphite' })['--ytmd-animate']).toBe('paused')
    expect(buildVars({ ...APPEARANCE_DEFAULTS })['--ytmd-animate']).toBe('paused')
    expect(GRADIENTS.length).toBeGreaterThanOrEqual(4)
  })

  it('the ambient theme uses album colors for glows and accent, others ignore them', () => {
    const ambient = { a: 'rgba(1,2,3,0.5)', b: 'rgba(4,5,6,0.4)', c: 'rgba(7,8,9,0.3)', accent: '#12ab34' }
    const a = buildVars({ ...APPEARANCE_DEFAULTS, theme: 'ambient' }, ambient)
    expect(a['--ytmd-accent']).toBe('#12ab34')
    expect(a['--ytmd-ambient-a']).toBe('rgba(1,2,3,0.5)')
    expect(a['--ytmd-bg-gradient']).toContain('var(--ytmd-ambient-a)')
    expect(buildVars({ ...APPEARANCE_DEFAULTS, theme: 'synthwave' }, ambient)['--ytmd-accent']).toBe('#ff2fd0')
  })

  it('keeps the cover inside the bar and reserves room for track metadata', () => {
    const css = buildBaseCss()
    expect(css).not.toContain('scale(2.6)')
    expect(css).toContain('.thumbnail-image-wrapper:hover { transform: none !important;')
    expect(css).toContain('ytmusic-player-bar .middle-controls { flex: 1 1 0 !important;')
  })

  it('base CSS themes the whole app: every hardcoded #030303 / #212121 surface is re-pointed at a token', () => {
    const css = buildBaseCss()
    for (const sel of [
      'ytmusic-app',
      'ytmusic-app-layout',
      '#nav-bar-background',
      'ytmusic-guide-renderer',
      '#guide-wrapper',
      '#mini-guide-background',
      'ytmusic-player-bar',
      '#player-bar-background',
      'ytmusic-browse-response',
      'ytmusic-search-box',
      'ytmusic-chip-cloud-renderer',
      'ytmusic-menu-popup-renderer',
      'tp-yt-iron-dropdown'
    ]) {
      expect(css, sel).toContain(sel)
    }
    // the palette variables YouTube Music resolves its backgrounds from
    expect(css).toContain('--ytmusic-color-black4: var(--ytmd-bg-base)')
    expect(css).toContain('--ytmusic-color-black1: var(--ytmd-bg-elevated)')
    expect(css).toContain('--ytmusic-nav-bar: var(--ytmd-bg-surface-glass)')
    // no raw hex of YouTube's own palette survives in the rules (comments may name them)
    expect(css.replace(/\/\*[\s\S]*?\*\//g, '')).not.toMatch(/#030303|#212121/i)
  })

  it('the ambient layer is fixed, behind the content, and promoted so scrolling never repaints it', () => {
    const css = buildBaseCss()
    const layer = /#ytmd-bg \{([^}]*)\}/.exec(css)![1]
    expect(layer).toContain('position: fixed')
    expect(layer).toContain('z-index: -2')
    expect(layer).toContain('contain: strict')
    expect(/#ytmd-bg \.ytmd-grad \{([^}]*)\}/.exec(css)![1]).toContain('will-change: transform')
    expect(css).toContain('html, body { background: transparent !important')
  })

  it('base CSS references variables only (so updates are setProperty-cheap)', () => {
    const css = buildBaseCss()
    expect(css).toContain('var(--ytmd-bg-gradient)')
    expect(css).toContain('backdrop-filter')
    expect(css).not.toMatch(/url\(\s*['"]?https?:/)
  })
})

/** Builds a BGRA bitmap from [r,g,b] fills. */
function bitmap(w: number, h: number, pick: (x: number, y: number) => [number, number, number, number?]): Uint8Array {
  const out = new Uint8Array(w * h * 4)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const [r, g, b, a = 255] = pick(x, y)
      const o = (y * w + x) * 4
      out[o] = b
      out[o + 1] = g
      out[o + 2] = r
      out[o + 3] = a
    }
  }
  return out
}

describe('album art palette extraction', () => {
  it('finds the dominant saturated colors, ignoring black/white/transparent', () => {
    const data = bitmap(32, 32, (x, y) => {
      if (y < 4) return [255, 255, 255] // white border strip
      if (y > 28) return [0, 0, 0] // black strip
      if (x === 0) return [10, 200, 10, 0] // transparent column
      return x < 20 ? [220, 30, 40] : [30, 90, 220] // red 60%, blue 40%
    })
    const colors = dominantColors(data, 32, 32, 'bgra', 3)
    expect(colors.length).toBe(2)
    expect(colors[0].r).toBeGreaterThan(180) // red wins
    expect(colors[0].b).toBeLessThan(80)
    expect(colors[1].b).toBeGreaterThan(180) // then blue
  })

  it('reads RGBA order too', () => {
    const rgba = new Uint8Array(4 * 4 * 4)
    for (let i = 0; i < 16; i++) rgba.set([200, 40, 40, 255], i * 4)
    expect(dominantColors(rgba, 4, 4, 'rgba', 1)[0].r).toBeGreaterThan(150)
  })

  it('returns nothing for blank art and null ambient', () => {
    const black = bitmap(8, 8, () => [0, 0, 0])
    expect(dominantColors(black, 8, 8)).toEqual([])
    expect(paletteToAmbient([])).toBeNull()
  })

  it('turns colors into dark translucent glows and a lively accent', () => {
    const amb = paletteToAmbient([{ r: 200, g: 40, b: 60 }])!
    expect(amb.a).toMatch(/^rgba\(\d+,\d+,\d+,0\.55\)$/)
    expect(amb.accent).toMatch(/^#[0-9a-f]{6}$/)
    // glows stay dark so the UI remains readable
    const [r, g, b] = /rgba\((\d+),(\d+),(\d+)/.exec(amb.a)!.slice(1).map(Number)
    expect(Math.max(r, g, b)).toBeLessThan(180)
    // even a single-color cover gets companion colors for b and c
    expect(amb.b).not.toBe(amb.a)
  })
})

describe('background image sniffing', () => {
  const pad = (bytes: number[]): Uint8Array => Uint8Array.from([...bytes, ...new Array(Math.max(0, 16 - bytes.length)).fill(0)])
  it('recognizes real image headers', () => {
    expect(sniffImageType(pad([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe('png')
    expect(sniffImageType(pad([0xff, 0xd8, 0xff, 0xe0]))).toBe('jpeg')
    expect(sniffImageType(pad([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]))).toBe('gif')
    expect(sniffImageType(pad([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]))).toBe('webp')
    expect(sniffImageType(pad([0, 0, 0, 0x1c, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66]))).toBe('avif')
  })
  it('rejects executables, scripts, svg and short files renamed to .png', () => {
    expect(sniffImageType(pad([0x4d, 0x5a, 0x90, 0x00]))).toBeNull() // MZ (exe)
    expect(sniffImageType(new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>'))).toBeNull()
    expect(sniffImageType(new TextEncoder().encode('<script>alert(1)</script>'))).toBeNull()
    expect(sniffImageType(Uint8Array.from([1, 2, 3]))).toBeNull()
  })
})
