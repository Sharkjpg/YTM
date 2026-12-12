/**
 * Parsing and validation of global hotkey accelerators ("Ctrl+Alt+Space"). Pure so the rules are tested:
 * a global shortcut without a modifier would hijack a plain key everywhere, so one is required (media keys and the
 * function keys F1-F24 excepted, since those rarely mean anything while typing), and exactly one non-modifier key must
 * be present.
 */

const MODIFIERS: Record<string, string> = {
  ctrl: 'Ctrl',
  control: 'Ctrl',
  commandorcontrol: 'CommandOrControl',
  cmdorctrl: 'CommandOrControl',
  alt: 'Alt',
  option: 'Alt',
  shift: 'Shift',
  super: 'Super',
  meta: 'Super',
  win: 'Super',
  cmd: 'Super',
  command: 'Super'
}

const NAMED_KEYS: Record<string, string> = {
  space: 'Space',
  tab: 'Tab',
  backspace: 'Backspace',
  delete: 'Delete',
  del: 'Delete',
  insert: 'Insert',
  return: 'Enter',
  enter: 'Enter',
  up: 'Up',
  down: 'Down',
  left: 'Left',
  right: 'Right',
  home: 'Home',
  end: 'End',
  pageup: 'PageUp',
  pagedown: 'PageDown',
  escape: 'Escape',
  esc: 'Escape',
  plus: 'Plus',
  printscreen: 'PrintScreen'
}

/** Keys that are fine without a modifier. */
const MEDIA_KEYS: Record<string, string> = {
  mediaplaypause: 'MediaPlayPause',
  medianexttrack: 'MediaNextTrack',
  mediaprevioustrack: 'MediaPreviousTrack',
  mediastop: 'MediaStop',
  volumeup: 'VolumeUp',
  volumedown: 'VolumeDown',
  volumemute: 'VolumeMute'
}

/** Function keys ("F7") may be bound on their own, like media keys. */
export function isFunctionKey(key: string): boolean {
  return /^F([1-9]|1\d|2[0-4])$/.test(key)
}

/** Keys that may be a global hotkey without any modifier. */
function isBareGlobalKey(key: string): boolean {
  return Object.values(MEDIA_KEYS).includes(key) || isFunctionKey(key)
}

const MODIFIER_ORDER = ['CommandOrControl', 'Ctrl', 'Alt', 'Shift', 'Super']

function normalizeKey(raw: string): string | null {
  const k = raw.trim().toLowerCase()
  if (MEDIA_KEYS[k]) return MEDIA_KEYS[k]
  if (NAMED_KEYS[k]) return NAMED_KEYS[k]
  if (/^f([1-9]|1\d|2[0-4])$/.test(k)) return k.toUpperCase()
  if (/^[a-z0-9]$/.test(k)) return k.toUpperCase()
  if (/^[-=,./;'[\]\\`]$/.test(k)) return k
  return null
}

/** Canonical form ("ctrl + alt+space" -> "Ctrl+Alt+Space"), or null when it is not a usable global hotkey. */
export function normalizeAccelerator(input: unknown): string | null {
  if (typeof input !== 'string' || input.length > 60) return null
  const parts = input
    .split('+')
    .map((p) => p.trim())
    .filter((p) => p !== '')
  // "Ctrl++" style input: an empty part right before the end means the key is "+".
  if (/\+\s*\+\s*$/.test(input)) parts.push('plus')
  if (parts.length === 0) return null

  const modifiers = new Set<string>()
  let key: string | null = null
  for (const part of parts) {
    const mod = MODIFIERS[part.toLowerCase()]
    if (mod) {
      if (modifiers.has(mod)) return null
      modifiers.add(mod)
      continue
    }
    if (key !== null) return null // two keys
    key = normalizeKey(part)
    if (key === null) return null
  }
  if (key === null) return null
  if (modifiers.has('CommandOrControl') && modifiers.has('Ctrl')) return null
  if (modifiers.size === 0 && !isBareGlobalKey(key)) return null
  const mods = MODIFIER_ORDER.filter((m) => modifiers.has(m))
  return [...mods, key].join('+')
}

export interface HotkeyPlan {
  /** action id -> canonical accelerator to register */
  register: Record<string, string>
  /** action id -> why it is not registered */
  problems: Record<string, string>
}

/** Validates the configured hotkeys: empty = unbound, invalid or duplicated ones are reported, not registered. */
export function planHotkeys(config: Record<string, unknown>, actions: readonly string[]): HotkeyPlan {
  const register: Record<string, string> = {}
  const problems: Record<string, string> = {}
  const owner = new Map<string, string>()
  for (const action of actions) {
    const raw = config[action]
    if (typeof raw !== 'string' || raw.trim() === '') continue
    const accel = normalizeAccelerator(raw)
    if (!accel) {
      problems[action] = `"${raw}" is not a valid shortcut (needs a modifier such as Ctrl or Alt plus one key, or a single F1-F24 / media key)`
      continue
    }
    const taken = owner.get(accel.toLowerCase())
    if (taken) {
      problems[action] = `${accel} is already used for ${taken}`
      continue
    }
    owner.set(accel.toLowerCase(), action)
    register[action] = accel
  }
  return { register, problems }
}

// ------------------------------------------------------------------------- in-app shortcuts and the recorder

/**
 * Like `normalizeAccelerator`, but bare keys are allowed: in-app shortcuts only act while YTM Desktop has focus
 * (and never while a text field is focused), so "Space" or "M" cannot hijack anything outside the app.
 */
export function normalizeAppAccelerator(input: unknown): string | null {
  if (typeof input !== 'string' || input.length > 60) return null
  const probe = normalizeAccelerator(input)
  if (probe) return probe
  // A single bare key ("m", "Space", "F5") is valid here; anything else without a modifier is not.
  const parts = input.split('+').map((p) => p.trim()).filter(Boolean)
  if (parts.length !== 1 || /^(ctrl|control|alt|option|shift|super|meta|win|cmd|command|commandorcontrol|cmdorctrl)$/i.test(parts[0])) return null
  return normalizeKey(parts[0])
}

const CODE_KEYS: Record<string, string> = {
  Space: 'Space', ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right', Enter: 'Enter', NumpadEnter: 'Enter',
  Escape: 'Escape', Tab: 'Tab', Backspace: 'Backspace', Delete: 'Delete', Insert: 'Insert', Home: 'Home', End: 'End',
  PageUp: 'PageUp', PageDown: 'PageDown', PrintScreen: 'PrintScreen', Minus: '-', Equal: '=', Comma: ',', Period: '.', Slash: '/',
  Semicolon: ';', Quote: "'", BracketLeft: '[', BracketRight: ']', Backslash: '\\', Backquote: '`',
  MediaPlayPause: 'MediaPlayPause', MediaTrackNext: 'MediaNextTrack', MediaTrackPrevious: 'MediaPreviousTrack', MediaStop: 'MediaStop',
  AudioVolumeUp: 'VolumeUp', AudioVolumeDown: 'VolumeDown', AudioVolumeMute: 'VolumeMute'
}

export interface KeyLike {
  /** `KeyboardEvent.code` (layout independent: "KeyA", "Digit1", "Space"). */
  code: string
  ctrl: boolean
  alt: boolean
  shift: boolean
  meta: boolean
}

/**
 * Canonical accelerator for a key press ("Ctrl+Alt+Space"), or null while only modifiers are held / the key has no
 * accelerator name. Shared by the recorder in Settings (KeyboardEvent) and the in-app matcher (Electron's `Input`),
 * so what you record is exactly what is later matched.
 */
export function acceleratorFromKey(k: KeyLike): string | null {
  let key: string | null = null
  const c = k.code
  if (CODE_KEYS[c]) key = CODE_KEYS[c]
  else if (/^Key[A-Z]$/.test(c)) key = c.slice(3)
  else if (/^Digit[0-9]$/.test(c)) key = c.slice(5)
  else if (/^Numpad[0-9]$/.test(c)) key = c.slice(6)
  else if (/^F([1-9]|1\d|2[0-4])$/.test(c)) key = c
  if (!key) return null
  const mods = [k.ctrl && 'Ctrl', k.alt && 'Alt', k.shift && 'Shift', k.meta && 'Super'].filter(Boolean) as string[]
  return [...mods, key].join('+')
}

/** Comparison key: case-insensitive, with "CommandOrControl" read as Ctrl (Windows). */
export function accelKey(accel: string): string {
  return accel.toLowerCase().replace(/commandorcontrol/g, 'ctrl')
}

export interface ShortcutPlan {
  /** action id -> canonical accelerator */
  bindings: Record<string, string>
  /** action id -> why it is not active */
  problems: Record<string, string>
}

/** Validates in-app shortcuts. Empty = unbound; invalid and duplicated ones are reported, not bound. */
export function planAppShortcuts(config: Record<string, unknown>, actions: readonly string[]): ShortcutPlan {
  const bindings: Record<string, string> = {}
  const problems: Record<string, string> = {}
  const owner = new Map<string, string>()
  for (const action of actions) {
    const raw = config[action]
    if (typeof raw !== 'string' || raw.trim() === '') continue
    const accel = normalizeAppAccelerator(raw)
    if (!accel) {
      problems[action] = `"${raw}" is not a valid shortcut`
      continue
    }
    const key = accelKey(accel)
    const taken = owner.get(key)
    if (taken) {
      problems[action] = `${accel} is already used for ${taken}`
      continue
    }
    owner.set(key, action)
    bindings[action] = accel
  }
  return { bindings, problems }
}
