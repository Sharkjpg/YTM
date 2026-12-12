import playerBarCss from './player-bar.css?raw'

/**
 * Theme catalog + CSS generation for the Appearance plugin. Pure and shared: the main process
 * builds the variables, the YouTube page and our own React windows consume them.
 */

export type BackgroundMode = 'theme' | 'gradient' | 'album' | 'image'
/**
 * Top-level look. `album` = colors follow the cover art, `oled` = pure black, `classic` = YouTube Music's own
 * dark palette, `custom` = whichever entry of THEMES is picked in `theme`.
 */
export type ThemeMode = 'custom' | 'album' | 'oled' | 'classic'
export type PlayerBarStyle = 'glass' | 'docked'

const THEME_MODES:ThemeMode[] = ['custom', 'album', 'oled', 'classic']
const MODE_THEME: Record<Exclude<ThemeMode, 'custom'>, string> = { album: 'ambient', oled: 'midnight', classic: 'classic' }

export interface AppearanceSettings {
  mode: ThemeMode
  /** Accent color override as #rrggbb, or '' to use the theme / album accent. */
  accent: string
  playerBar: PlayerBarStyle
  /** Page text scale in percent (90..125). */
  fontScale: number
  hideUpgrade: boolean
  hideSamples: boolean
  hideExplore: boolean
  hidePodcasts: boolean
  compactSidebar: boolean
  theme: string
  background: BackgroundMode
  gradient: string
  /** File name inside userData/backgrounds (never a path). */
  imageFile: string
  /** 0..40 px */
  blur: number
  /** 0..90 % */
  dim: number
  /** 0..100: how see-through the UI surfaces are. */
  glass: number
  customCss: string
}

export const APPEARANCE_DEFAULTS: AppearanceSettings = {
  mode: 'custom',
  accent: '',
  playerBar: 'glass',
  fontScale: 100,
  hideUpgrade: false,
  hideSamples: false,
  hideExplore: false,
  hidePodcasts: false,
  compactSidebar: false,
  theme: 'midnight',
  background: 'theme',
  gradient: 'aurora',
  imageFile: '',
  blur: 18,
  dim: 35,
  glass: 40,
  customCss: ''
}

export const MAX_CUSTOM_CSS = 40_000

export interface ThemeDef {
  id: string
  name: string
  description: string
  /** Three swatch colors for the picker. */
  swatch: [string, string, string]
  bg: string
  /** Opaque base color of cards / bars (hex). */
  surface: string
  surface2: string
  line: string
  fg: string
  muted: string
  accent: string
  accent2: string
  /** CSS background (gradients) painted under everything when the background mode is "theme". */
  gradient: string
  /** Frosted look: surfaces default to translucent with a backdrop blur. */
  glassy: boolean
  /** Colors follow the album art. */
  ambient?: boolean
}

export const THEMES: ThemeDef[] = [
  {
    id: 'midnight',
    name: 'Midnight Black',
    description: 'True OLED: pure #000 surfaces, crisp contrast, a faint accent glow.',
    swatch: ['#000000', '#141414', '#ff3d5a'],
    bg: '#000000',
    surface: '#0a0a0a',
    surface2: '#141414',
    line: '#1f1f22',
    fg: '#f5f5f7',
    muted: '#8a8a93',
    accent: '#ff3d5a',
    accent2: '#ff8a9b',
    gradient: 'radial-gradient(900px 420px at 50% 115%, rgba(255,61,90,0.10), transparent 70%), #000000',
    glassy: false
  },
  {
    id: 'obsidian',
    name: 'Obsidian Glass',
    description: 'Deep charcoal with frosted, translucent cards and hairline borders.',
    swatch: ['#0d0f12', '#222831', '#8ab4ff'],
    bg: '#0d0f12',
    surface: '#1b2027',
    surface2: '#242b34',
    line: 'rgba(255,255,255,0.09)',
    fg: '#eef1f6',
    muted: '#8d97a6',
    accent: '#8ab4ff',
    accent2: '#b9d0ff',
    gradient:
      'radial-gradient(1100px 560px at 8% -10%, rgba(120,140,175,0.17), transparent 70%), radial-gradient(800px 500px at 100% 0%, rgba(90,110,145,0.12), transparent 70%), #0d0f12',
    glassy: true
  },
  {
    id: 'synthwave',
    name: 'Synthwave Dusk',
    description: 'Dark indigo and violet with soft neon magenta and cyan highlights.',
    swatch: ['#1a0b3b', '#ff2fd0', '#22e5ff'],
    bg: '#120a24',
    surface: '#1f1042',
    surface2: '#2b1658',
    line: 'rgba(255,47,208,0.22)',
    fg: '#f6eaff',
    muted: '#a58bd3',
    accent: '#ff2fd0',
    accent2: '#22e5ff',
    gradient:
      'radial-gradient(700px 420px at 15% 105%, rgba(255,47,208,0.20), transparent 70%), radial-gradient(700px 420px at 95% -5%, rgba(34,229,255,0.15), transparent 70%), linear-gradient(160deg, #1a0b3b 0%, #2a0f4d 48%, #12062b 100%)',
    glassy: true
  },
  {
    id: 'vinyl',
    name: 'Warm Vinyl',
    description: 'Cozy espresso and amber, inspired by analog audio gear.',
    swatch: ['#140e0a', '#3a2619', '#ffb347'],
    bg: '#140e0a',
    surface: '#221710',
    surface2: '#2e2016',
    line: '#3a281b',
    fg: '#f5e8d6',
    muted: '#a88d73',
    accent: '#ffb347',
    accent2: '#e8793a',
    gradient:
      'radial-gradient(800px 460px at 85% -10%, rgba(255,179,71,0.14), transparent 70%), linear-gradient(165deg, #1d140d 0%, #0f0906 100%)',
    glassy: false
  },
  {
    id: 'ambient',
    name: 'Dynamic Album Ambient',
    description: 'Colors drawn from the current album art, cross-fading as songs change.',
    swatch: ['#2a3a5a', '#6a3a5a', '#f0b060'],
    bg: '#08080c',
    surface: '#13131a',
    surface2: '#1b1b25',
    line: 'rgba(255,255,255,0.09)',
    fg: '#f4f4f8',
    muted: '#9a9aae',
    accent: '#ff7a59',
    accent2: '#ffb199',
    gradient: '#08080c',
    glassy: true,
    ambient: true
  },
  {
    id: 'classic',
    name: 'Classic YTM Dark',
    description: "YouTube Music's own dark palette, left as the site ships it.",
    swatch: ['#030303', '#212121', '#ff0000'],
    bg: '#030303',
    surface: '#161616',
    surface2: '#212121',
    line: 'rgba(255,255,255,0.1)',
    fg: '#ffffff',
    muted: '#aaaaaa',
    accent: '#ff0000',
    accent2: '#ff4e45',
    gradient: '#030303',
    glassy: false
  }
]

/** The theme actually in effect: the mode's fixed theme, or the picked one in `custom` mode. */
export function resolveTheme(s: Pick<AppearanceSettings, 'mode' | 'theme'>): ThemeDef {
  return getTheme(s.mode === 'custom' ? s.theme : MODE_THEME[s.mode])
}

export interface GradientDef {
  id: string
  name: string
  css: string
  animated: boolean
}

export const GRADIENTS: GradientDef[] = [
  {
    id: 'aurora',
    name: 'Aurora (animated)',
    animated: true,
    css: 'radial-gradient(60% 50% at 20% 20%, rgba(31,111,107,0.45), transparent 70%), radial-gradient(50% 60% at 80% 30%, rgba(91,63,209,0.42), transparent 70%), radial-gradient(60% 60% at 50% 95%, rgba(209,64,127,0.30), transparent 70%), #07090d'
  },
  {
    id: 'ember',
    name: 'Ember (animated)',
    animated: true,
    css: 'radial-gradient(55% 55% at 15% 85%, rgba(214,69,36,0.40), transparent 70%), radial-gradient(55% 50% at 85% 15%, rgba(235,150,40,0.28), transparent 70%), #0b0605'
  },
  { id: 'dusk', name: 'Dusk', animated: false, css: 'linear-gradient(180deg, #161230 0%, #07060d 100%)' },
  { id: 'deepspace', name: 'Deep space', animated: false, css: 'radial-gradient(circle at 30% 20%, #111d40 0%, #05060c 70%)' },
  { id: 'graphite', name: 'Graphite', animated: false, css: 'linear-gradient(135deg, #1b1c21 0%, #0a0a0c 100%)' }
]

function getTheme(id: string): ThemeDef {
  return THEMES.find((t) => t.id === id) ?? THEMES[0]
}

function getGradient(id: string): GradientDef {
  return GRADIENTS.find((g) => g.id === id) ?? GRADIENTS[0]
}

const BACKGROUND_MODES: BackgroundMode[] = ['theme', 'gradient', 'album', 'image']
const clamp = (n: unknown, min: number, max: number, fallback: number): number => {
  const v = typeof n === 'number' && Number.isFinite(n) ? n : fallback
  return Math.min(max, Math.max(min, v))
}

/** Never trust stored/IPC values: unknown ids fall back, numbers are clamped, file names reduced. */
export function sanitizeAppearance(raw: Record<string, unknown>): AppearanceSettings {
  const d = APPEARANCE_DEFAULTS
  const theme = typeof raw.theme === 'string' && THEMES.some((t) => t.id === raw.theme) ? raw.theme : d.theme
  const gradient = typeof raw.gradient === 'string' && GRADIENTS.some((g) => g.id === raw.gradient) ? raw.gradient : d.gradient
  const background = BACKGROUND_MODES.includes(raw.background as BackgroundMode) ? (raw.background as BackgroundMode) : d.background
  const imageFile =
    typeof raw.imageFile === 'string' && /^[^\\/:*?"<>|\u0000-\u001f]{1,120}$/.test(raw.imageFile) && !raw.imageFile.startsWith('.')
      ? raw.imageFile
      : ''
  return {
    mode: THEME_MODES.includes(raw.mode as ThemeMode) ? (raw.mode as ThemeMode) : d.mode,
    accent: typeof raw.accent === 'string' && /^#[0-9a-f]{6}$/i.test(raw.accent.trim()) ? raw.accent.trim().toLowerCase() : '',
    playerBar: raw.playerBar === 'docked' ? 'docked' : 'glass',
    fontScale: clamp(raw.fontScale, 90, 125, d.fontScale),
    hideUpgrade: raw.hideUpgrade === true,
    hideSamples: raw.hideSamples === true,
    hideExplore: raw.hideExplore === true,
    hidePodcasts: raw.hidePodcasts === true,
    compactSidebar: raw.compactSidebar === true,
    theme,
    background,
    gradient,
    imageFile,
    blur: clamp(raw.blur, 0, 40, d.blur),
    dim: clamp(raw.dim, 0, 90, d.dim),
    glass: clamp(raw.glass, 0, 100, d.glass),
    customCss: typeof raw.customCss === 'string' ? raw.customCss.slice(0, MAX_CUSTOM_CSS) : ''
  }
}

// ----------------------------------------------------------------- colors
function hexToRgb(hex: string): [number, number, number] {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim())
  if (!m) return [0, 0, 0]
  const n = parseInt(m[1], 16)
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
}

export function rgba(hex: string, alpha: number): string {
  const [r, g, b] = hexToRgb(hex)
  return `rgba(${r},${g},${b},${Math.round(alpha * 1000) / 1000})`
}

export interface AmbientColors {
  a: string
  b: string
  c: string
  accent: string
}

const DEFAULT_AMBIENT: AmbientColors = {
  a: 'rgba(60,80,130,0.45)',
  b: 'rgba(120,60,110,0.38)',
  c: 'rgba(200,120,70,0.28)',
  accent: '#ff7a59'
}

/**
 * Every CSS custom property the theme needs, as one flat map. Applied to the YouTube page
 * (`--ytmd-*`) and, translated by `toRendererVars`, to our own windows (`--color-*`).
 */
export function buildVars(s: AppearanceSettings, ambient?: AmbientColors | null): Record<string, string> {
  const theme = resolveTheme(s)
  const amb = theme.ambient ? (ambient ?? DEFAULT_AMBIENT) : null
  const accent = s.accent || (amb ? amb.accent : theme.accent)

  let bgGradient: string
  let animated = false
  if (s.background === 'gradient') {
    const g = getGradient(s.gradient)
    bgGradient = g.css
    animated = g.animated
  } else if (amb) {
    bgGradient =
      'radial-gradient(70% 60% at 12% 8%, var(--ytmd-ambient-a), transparent 72%), radial-gradient(60% 70% at 92% 18%, var(--ytmd-ambient-b), transparent 72%), radial-gradient(75% 60% at 50% 104%, var(--ytmd-ambient-c), transparent 72%), ' +
      theme.bg
  } else {
    bgGradient = theme.gradient
  }

  // Slider 0 = fully opaque UI, 100 = mostly see-through. Glassy themes get a little extra.
  const base = s.glass / 100
  const alpha = Math.round((1 - 0.88 * Math.min(1, base + (theme.glassy ? 0.12 : 0))) * 1000) / 1000
  const glassBlur = Math.round(s.glass * 0.22 + (theme.glassy ? 6 : 0))

  const accentHex = accent.startsWith('#') ? accent : '#ff7a59'
  const accentGlow = rgba(accentHex, 0.35)
  const surfaceGlass = rgba(theme.surface, alpha)
  const elevatedGlass = rgba(theme.surface2, Math.min(1, alpha + 0.08))

  const vars: Record<string, string> = {
    // ---- The unified token set. Shared by the YouTube page, our own windows (see `toRendererVars`) and custom CSS.
    '--ytmd-bg-base': theme.bg,
    '--ytmd-bg-surface': theme.surface,
    '--ytmd-bg-elevated': theme.surface2,
    '--ytmd-bg-gradient': bgGradient,
    '--ytmd-accent': accent,
    '--ytmd-accent-soft': rgba(accentHex, 0.16),
    '--ytmd-accent-glow': accentGlow,
    '--ytmd-border': theme.line,
    '--ytmd-text-primary': theme.fg,
    '--ytmd-text-muted': theme.muted,
    // ---- Translucent variants of the surfaces (the "glass" slider), used by the page's bars and panels.
    '--ytmd-bg-surface-glass': surfaceGlass,
    '--ytmd-bg-elevated-glass': elevatedGlass,
    '--ytmd-accent-2': s.accent || (amb ? amb.accent : theme.accent2),
    // ---- Legacy names, kept so existing custom CSS keeps working. New code should use the tokens above.
    '--ytmd-bg': theme.bg,
    '--ytmd-surface': theme.surface,
    '--ytmd-surface-2': theme.surface2,
    '--ytmd-surface-glass': surfaceGlass,
    '--ytmd-surface-2-glass': elevatedGlass,
    '--ytmd-line': theme.line,
    '--ytmd-fg': theme.fg,
    '--ytmd-muted': theme.muted,
    '--ytm-accent': accent,
    '--ytm-glow': accentGlow,
    '--ytm-surface': s.glass > 0 ? surfaceGlass : theme.surface,
    // ---- Effect knobs.
    '--ytmd-font-scale': String(s.fontScale / 100),
    '--ytmd-blur': `${s.blur}px`,
    '--ytmd-dim': String(s.dim / 100),
    '--ytmd-glass-blur': `${glassBlur}px`,
    '--ytmd-animate': animated ? 'running' : 'paused'
  }
  const a = amb ?? DEFAULT_AMBIENT
  vars['--ytmd-ambient-a'] = a.a
  vars['--ytmd-ambient-b'] = a.b
  vars['--ytmd-ambient-c'] = a.c
  return vars
}

/** Attribute flags set on <html> of the YouTube page (CSS keys off them; values are fixed tokens). */
export function buildFlags(s: AppearanceSettings): Record<string, string> {
  const hidden = [s.hideUpgrade && 'upgrade', s.hideSamples && 'samples', s.hideExplore && 'explore', s.hidePodcasts && 'podcasts'].filter(Boolean)
  return {
    ytmdBar: s.playerBar,
    ytmdCompact: s.compactSidebar ? '1' : '0',
    ytmdScale: s.fontScale === 100 ? '' : '1',
    ytmdHide: hidden.join(' ')
  }
}

/** Token names our own windows receive (the same `--ytmd-*` names the YouTube page uses). */
const RENDERER_VARS = [
  '--ytmd-bg-base',
  '--ytmd-bg-surface',
  '--ytmd-bg-elevated',
  '--ytmd-bg-gradient',
  '--ytmd-ambient-a',
  '--ytmd-ambient-b',
  '--ytmd-ambient-c',
  '--ytmd-accent',
  '--ytmd-accent-soft',
  '--ytmd-accent-glow',
  '--ytmd-border',
  '--ytmd-text-primary',
  '--ytmd-text-muted'
] as const

/**
 * The subset our own React windows use. Same names as the page: the renderer stylesheet maps its Tailwind
 * `--color-*` palette onto them, so a theme change reaches the settings window, title bar and the page identically.
 */
export function toRendererVars(vars: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const name of RENDERER_VARS) out[name] = vars[name]
  return out
}

/**
 * Static stylesheet injected once per page load. It only references variables, so every
 * later change (theme, sliders, album colors) is just `setProperty` on <html>: instant,
 * with no stylesheet churn and smooth transitions for the ambient colors.
 */
export function buildBaseCss(): string {
  return `
/* ============================================================================================================
   1. TOKEN BRIDGE. YouTube Music hardcodes #030303 / #212121 (and #181818, #333) as custom properties on <html> /
      ytmusic-app, then reads them everywhere. Re-pointing the properties themes every component that uses them, with
      no selector chains to maintain. Each value is a --ytmd-* token, so a theme switch is a setProperty on <html>.
   ============================================================================================================ */
html, ytmusic-app, ytmusic-app-layout {
  /* page + palette: black4 = #030303, black1 = #212121, black2 = #181818 */
  --ytmusic-background: var(--ytmd-bg-base) !important;
  --ytmusic-player-page-background: var(--ytmd-bg-base) !important;
  --ytmusic-detail-header: var(--ytmd-bg-base) !important;
  --ytmusic-general-background-a: transparent !important;
  --ytmusic-general-background-b: transparent !important;
  --ytmusic-general-background-c: transparent !important;
  --ytmusic-color-black4: var(--ytmd-bg-base) !important;
  --ytmusic-color-black2: var(--ytmd-bg-surface) !important;
  --ytmusic-color-black1: var(--ytmd-bg-elevated) !important;
  --ytmusic-brand-background-solid: var(--ytmd-bg-elevated) !important;
  /* chrome */
  --ytmusic-nav-bar: var(--ytmd-bg-surface-glass) !important;
  --ytmusic-player-bar-background: var(--ytmd-bg-surface-glass) !important;
  --ytmusic-search-background: var(--ytmd-bg-elevated-glass) !important;
  --ytmusic-search-bar-background-bauhaus: var(--ytmd-bg-elevated-glass) !important;
  --ytmusic-search-border: var(--ytmd-border) !important;
  --ytmusic-search-bar-border-bauhaus: var(--ytmd-border) !important;
  /* menus, dropdowns, dialogs, panels */
  --ytmusic-menu-popup-background: var(--ytmd-bg-elevated) !important;
  --ytmusic-dropdown-background: var(--ytmd-bg-elevated) !important;
  --ytmusic-dialog-background-color: var(--ytmd-bg-elevated) !important;
  --ytmusic-footer-background: var(--ytmd-bg-surface) !important;
  --ytmusic-alert-with-actions-background: var(--ytmd-bg-surface) !important;
  --ytmusic-multiselect-form-footer-background: var(--ytmd-bg-surface) !important;
  --ytmusic-horizontal-action-card-background: var(--ytmd-bg-surface) !important;
  --ytmusic-item-section-info-panel-overview-background: var(--ytmd-bg-elevated) !important;
  --ytmusic-dropdown-item-hover-background: var(--ytmd-accent-soft) !important;
  --ytmusic-dropdown-border-color: var(--ytmd-border) !important;
  /* hover / focus / chips */
  --ytmusic-guide-hover: color-mix(in srgb, var(--ytmd-text-primary) 10%, transparent) !important;
  --ytmusic-menu-item-focus-background-color: var(--ytmd-accent-soft) !important;
  --ytmusic-menu-renderer-button-hover-background: color-mix(in srgb, var(--ytmd-text-primary) 10%, transparent) !important;
  --ytmusic-responsive-list-item-hover-background: color-mix(in srgb, var(--ytmd-text-primary) 7%, transparent) !important;
  --ytmusic-search-suggestion-focus-active-background: var(--ytmd-accent-soft) !important;
  --ytmusic-badge-chip-background: color-mix(in srgb, var(--ytmd-text-primary) 10%, transparent) !important;
  --ytmusic-badge-chip-inactive-hover: color-mix(in srgb, var(--ytmd-text-primary) 18%, transparent) !important;
  --ytmusic-explore-chip-background: color-mix(in srgb, var(--ytmd-text-primary) 13%, transparent) !important;
  /* lines + text + accent */
  --ytmusic-divider: var(--ytmd-border) !important;
  --ytmusic-guide-divider: var(--ytmd-border) !important;
  --ytmusic-ten-percent-layer: var(--ytmd-border) !important;
  --ytmusic-color-white1: var(--ytmd-text-primary) !important;
  --ytmusic-text-primary: var(--ytmd-text-primary) !important;
  --ytmusic-text-secondary: var(--ytmd-text-muted) !important;
  --ytmusic-call-to-action: var(--ytmd-accent) !important;
  --ytmusic-playback-progress-color: var(--ytmd-accent) !important;
  --ytmusic-static-brand-red: var(--ytmd-accent) !important;
  --yt-spec-base-background: var(--ytmd-bg-base) !important;
  --yt-spec-raised-background: var(--ytmd-bg-elevated-glass) !important;
  --yt-spec-menu-background: var(--ytmd-bg-elevated) !important;
  --yt-spec-text-primary: var(--ytmd-text-primary) !important;
  --yt-spec-text-secondary: var(--ytmd-text-muted) !important;
  --yt-spec-call-to-action: var(--ytmd-accent) !important;
  --yt-spec-static-brand-red: var(--ytmd-accent) !important;
  --yt-spec-10-percent-layer: var(--ytmd-border) !important;
  --paper-slider-active-color: var(--ytmd-accent) !important;
  --paper-slider-knob-color: var(--ytmd-accent) !important;
  --paper-slider-knob-start-color: var(--ytmd-accent) !important;
  --paper-progress-active-color: var(--ytmd-accent) !important;
  --paper-slider-secondary-color: var(--ytmd-border) !important;
}

/* ============================================================================================================
   2. SURFACES. Belt and braces for the elements that paint a solid color themselves (measured on the live page:
      body, #nav-bar-background, #guide-wrapper, #mini-guide-background, #player-bar-background, #suggestion-list,
      #player-page). User-origin !important beats the page's own rules, so each group is one flat selector list and
      no rule needs a deeper chain than the element it themes.
   ============================================================================================================ */
html, body { background: transparent !important; color: var(--ytmd-text-primary); }

/* 2a. Page canvas: transparent, so the fixed ambient layer (section 3) shows through every route. */
ytmusic-app, ytmusic-app-layout, ytmusic-app-layout > #content, #layout, #content, #main-panel, #player-page,
ytmusic-browse-response, ytmusic-search-page, ytmusic-player-page, ytmusic-section-list-renderer,
ytmusic-tabbed-search-results-renderer, ytmusic-two-column-browse-results-renderer, ytmusic-playlist-shelf-renderer,
ytmusic-shelf-renderer, ytmusic-carousel-shelf-renderer, ytmusic-immersive-header-renderer, ytmusic-detail-header-renderer,
ytmusic-responsive-header-renderer, ytmusic-header-renderer, ytmusic-item-section-renderer, ytmusic-chip-cloud-renderer,
ytmusic-guide-renderer, #guide-content, ytmusic-guide-section-renderer, ytmusic-search-box {
  background: transparent !important;
  background-color: transparent !important;
}

/* 2b. Chrome: header, sidebar (full + mini rail) and player bar share one translucent surface and one border. */
#nav-bar-background, #guide-wrapper, #mini-guide-background, #player-bar-background,
ytmusic-nav-bar, ytmusic-player-bar,
ytmusic-app-layout > [slot='player-bar'], ytmusic-app-layout > [slot='nav-bar'] {
  background: var(--ytmd-bg-surface-glass) !important;
  border-color: var(--ytmd-border) !important;
}
#nav-bar-divider { background: var(--ytmd-border) !important; }
/* One backdrop blur per bar. The wrappers that used to blur as well sat on the same pixels and only stacked GPU layers. */
ytmusic-nav-bar, ytmusic-player-bar {
  -webkit-backdrop-filter: blur(min(var(--ytmd-glass-blur), 12px));
  backdrop-filter: blur(min(var(--ytmd-glass-blur), 12px));
}

/* 2c. Search box, filter chips and every floating layer (dropdowns, hover menus, suggestions, dialogs, panels):
       a dense surface instead of a live blur of whatever is behind. */
ytmusic-search-box #input-box, ytmusic-search-box #suggestion-list {
  background: var(--ytmd-bg-elevated-glass) !important;
  border-color: var(--ytmd-border) !important;
}
ytmusic-av-toggle .av-toggle { background: var(--ytmd-bg-elevated) !important; }
ytmusic-av-toggle button:not([aria-pressed='true']) { background: transparent !important; }
ytmusic-chip-cloud-chip-renderer a { background: var(--ytmusic-badge-chip-background) !important; }
ytmusic-chip-cloud-chip-renderer[is-selected] a { background: var(--ytmd-accent-soft) !important; box-shadow: inset 0 0 0 1px var(--ytmd-accent); }
ytmusic-player-page #side-panel, ytmusic-player-queue, ytmusic-tabs, tp-yt-paper-dialog, ytmusic-menu-popup-renderer, ytmusic-popup-container tp-yt-paper-listbox,
ytmusic-dropdown-renderer tp-yt-paper-listbox, tp-yt-iron-dropdown #contentWrapper, ytmusic-search-suggestions-section, #suggestion-list,
ytmusic-player-expanding-menu, ytmusic-info-panel-overview-view-model {
  background: color-mix(in srgb, var(--ytmd-bg-elevated) 92%, transparent) !important;
  border-color: var(--ytmd-border) !important;
}

/* 2d. Hover states and accent glow. */
ytmusic-responsive-list-item-renderer:hover, ytmusic-two-row-item-renderer:hover { background: var(--ytmd-bg-surface-glass) !important; }


html {
  transition: --ytmd-ambient-a 1.6s ease, --ytmd-ambient-b 1.6s ease, --ytmd-ambient-c 1.6s ease;
}
/* ============================================================================================================
   3. FIXED AMBIENT LAYER. One viewport-sized layer pinned behind the scrolling page (z-index -2; the page canvas is
      transparent, section 2a). It never moves with the content, and it is its own compositor layer (contain +
      will-change), so the gradient is rasterized once and scrolling never repaints it. A theme change or an album
      crossfade only swaps the custom properties it reads.
   ============================================================================================================ */
#ytmd-bg {
  position: fixed !important; inset: 0 !important; z-index: -2 !important; overflow: hidden !important; pointer-events: none !important;
  background: var(--ytmd-bg-base) !important;
  contain: strict !important; isolation: isolate !important; transform: translateZ(0) !important;
}
#ytmd-bg .ytmd-grad {
  position: absolute !important; inset: -12% !important; background: var(--ytmd-bg-gradient) !important;
  will-change: transform !important; backface-visibility: hidden !important;
  animation: ytmd-drift 42s ease-in-out infinite alternate !important; animation-play-state: var(--ytmd-animate, paused) !important;
}
#ytmd-bg .ytmd-img {
  position: absolute !important; inset: -60px !important; background-size: cover !important; background-position: center !important; opacity: 0;
  filter: blur(var(--ytmd-blur)) saturate(1.2) !important; transform: scale(1.08); transition: opacity 1.4s ease !important;
  animation: ytmd-pan 60s ease-in-out infinite alternate !important; animation-play-state: var(--ytmd-img-animate, paused) !important;
}
#ytmd-dim { position: fixed !important; inset: 0 !important; z-index: -1 !important; background: rgba(0,0,0,var(--ytmd-dim, 0.35)) !important; pointer-events: none !important; transition: background 0.3s; }
@keyframes ytmd-drift { from { transform: translate3d(-2%, -1%, 0) scale(1); } to { transform: translate3d(2%, 2%, 0) scale(1.06); } }
@keyframes ytmd-pan { from { transform: scale(1.08) translate3d(-1%, 0, 0); } to { transform: scale(1.14) translate3d(1%, -1%, 0); } }
@media (prefers-reduced-motion: reduce) { #ytmd-bg .ytmd-grad, #ytmd-bg .ytmd-img { animation: none; } }
/* Window hidden or minimized (the bridge sets data-ytmd-hidden): animations stop and the live blurs are dropped until it returns. */
html[data-ytmd-hidden] #ytmd-bg .ytmd-grad, html[data-ytmd-hidden] #ytmd-bg .ytmd-img { animation-play-state: paused !important; }
html[data-ytmd-hidden] ytmusic-nav-bar, html[data-ytmd-hidden] ytmusic-player-bar { -webkit-backdrop-filter: none !important; backdrop-filter: none !important; }

/* ---------- font scale */
/* Only active when the scale is not 100%; the bridge measures YouTube's own root size first. */
html[data-ytmd-scale] { font-size: calc(var(--ytmd-base-font, 16px) * var(--ytmd-font-scale, 1)) !important; }

/* ---------- floating glass player bar */
html[data-ytmd-bar="glass"] :is(ytmusic-player-bar, ytmusic-miniplayer) {
  left: 12px !important; right: 12px !important; bottom: 10px !important; width: auto !important;
  border-radius: 14px !important; border: 1px solid var(--ytmd-border) !important; overflow: visible !important;
  background: color-mix(in srgb, var(--ytm-surface) 35%, var(--ytmd-surface)) !important;
  -webkit-backdrop-filter: blur(min(var(--ytmd-glass-blur), 14px)) !important; backdrop-filter: blur(min(var(--ytmd-glass-blur), 14px)) !important;
  box-shadow: 0 6px 20px rgba(0,0,0,.32) !important;
}
html[data-ytmd-bar="glass"] ytmusic-player-bar #progress-bar { left: 18px !important; right: 18px !important; width: auto !important; }

/* ---------- thicker, hover-scrubbable progress bar + live timestamp preview */
ytmusic-player-bar #progress-bar {
  --paper-slider-height: 3px; --paper-slider-active-color: var(--ytm-accent); --paper-slider-knob-color: var(--ytm-accent);
  --paper-slider-knob-start-color: var(--ytm-accent); --paper-slider-container-color: rgba(255,255,255,.14);
  transition: --paper-slider-height .15s ease;
}
ytmusic-player-bar #progress-bar:hover { --paper-slider-height: 5px; }
ytmusic-player-bar #progress-bar #sliderBar, ytmusic-player-bar #progress-bar #progressContainer { border-radius: 99px; }
ytmusic-player-bar #hover-time-info {
  background: rgba(20,20,24,.82) !important; color: #fff !important; padding: 3px 8px !important; border-radius: 8px !important;
  font-size: 12px !important; font-variant-numeric: tabular-nums; border: 1px solid var(--ytmd-border);
  pointer-events: none;
}

${playerBarCss}

/* ---------- sidebar: compact + decluttered (kinds are tagged on the entries by the theme bridge) */
html[data-ytmd-compact="1"] ytmusic-guide-entry-renderer tp-yt-paper-item, html[data-ytmd-compact="1"] ytmusic-guide-entry-renderer #items { min-height: 36px !important; }
html[data-ytmd-compact="1"] ytmusic-app-layout > [slot='guide'], html[data-ytmd-compact="1"] ytmusic-guide-renderer { --ytmusic-guide-width: 200px; }
ytmusic-guide-entry-renderer { transition: background-color .15s ease; border-radius: 10px; }
ytmusic-guide-entry-renderer[active], ytmusic-guide-entry-renderer.iron-selected { background: color-mix(in srgb, var(--ytm-accent) 18%, transparent) !important; }
html[data-ytmd-hide~="explore"] ytmusic-guide-entry-renderer[data-ytmd-kind="explore"],
html[data-ytmd-hide~="samples"] ytmusic-guide-entry-renderer[data-ytmd-kind="samples"],
html[data-ytmd-hide~="podcasts"] ytmusic-guide-entry-renderer[data-ytmd-kind="podcasts"],
html[data-ytmd-hide~="upgrade"] ytmusic-guide-entry-renderer[data-ytmd-kind="upgrade"],
html[data-ytmd-hide~="upgrade"] ytmusic-nav-bar a[href*="music_premium"],
html[data-ytmd-hide~="upgrade"] ytmusic-mealbar-promo-renderer { display: none !important; }

/* ---------- long playlist names: clean right padding, then an ellipsis (never a hard clip) */
ytmusic-guide-entry-renderer tp-yt-paper-item { padding-right: 14px !important; }
ytmusic-guide-entry-renderer tp-yt-paper-item .title,
ytmusic-guide-entry-renderer tp-yt-paper-item yt-formatted-string.title {
  min-width: 0 !important; padding-right: 8px !important; overflow: hidden !important; text-overflow: ellipsis !important; white-space: nowrap !important;
}
html[data-ytmd-bar="glass"] ytmusic-guide-renderer #guide-content { padding-bottom: 24px; }

/* ---------- thin, dark scrollbars that only show their thumb while the pane is hovered.
   YouTube Music sets scrollbar-color on its own scroll panes (Up Next, chip rows); once scrollbar-color or
   scrollbar-width is not "auto", Chromium ignores every ::-webkit-scrollbar rule, so these standard properties are
   what has to be overridden (a user-origin !important beats the page's own value). */
* { scrollbar-width: thin !important; scrollbar-color: transparent transparent !important; }
*:hover { scrollbar-color: color-mix(in srgb, var(--ytmd-text-primary) 30%, transparent) transparent !important; }

/* ---------- filter chips (Up Next, home): no scrollbar underneath, room on the right so the last chip is never cut
   off, a soft fade as the hint that there is more, and smooth scrolling (the wheel is mapped by the page script) */
iron-selector#chips {
  scrollbar-width: none !important; scroll-behavior: smooth; padding-inline-end: 32px !important; scroll-padding-inline: 16px 32px;
  -webkit-mask-image: linear-gradient(90deg, #000 calc(100% - 28px), transparent); mask-image: linear-gradient(90deg, #000 calc(100% - 28px), transparent);
}
iron-selector#chips::-webkit-scrollbar { display: none !important; }
`
}

/**
 * Tags a sidebar entry from its navigation endpoint (JSON) so CSS can hide it without relying on the UI
 * language. Self-contained: it is serialized into the YouTube page next to the theme bridge.
 */
export function classifyGuideEntry(endpointJson: string): string {
  const s = String(endpointJson || '').toLowerCase()
  if (s.indexOf('music_explore') >= 0) return 'explore'
  if (s.indexOf('music_home') >= 0) return 'home'
  if (s.indexOf('library') >= 0) return 'library'
  if (s.indexOf('sample') >= 0) return 'samples'
  if (s.indexOf('non_music_audio') >= 0 || s.indexOf('podcast') >= 0) return 'podcasts'
  if (s.indexOf('unlimited') >= 0 || s.indexOf('premium') >= 0 || s.indexOf('upgrade') >= 0) return 'upgrade'
  return ''
}

/**
 * Audio quality label from the player's "stats for nerds" `codecs` string ("0 / opus (251)").
 * Itags are YouTube's fixed audio formats; unknown ones fall back to the codec name. Self-contained.
 */
export function describeAudioFormat(codecs: string): string {
  const m = /(opus|mp4a|aac|vorbis)[^()]*\((\d+)\)/i.exec(String(codecs || ''))
  if (!m) return ''
  const itag = Number(m[2])
  const table: Record<number, string> = {
    249: 'Opus 249 • ~50kbps',
    250: 'Opus 250 • ~70kbps',
    251: 'Opus 251 • ~160kbps',
    774: 'Opus 774 • ~256kbps',
    139: 'AAC 139 • ~48kbps',
    140: 'AAC 140 • ~128kbps',
    141: 'AAC 141 • ~256kbps'
  }
  if (table[itag]) return table[itag]
  const name = /opus/i.test(m[1]) ? 'Opus' : /vorbis/i.test(m[1]) ? 'Vorbis' : 'AAC'
  return name + ' ' + itag
}
