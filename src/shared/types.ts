/** Types shared by main, preload, renderer, plugins and tests. No runtime imports here. */
import type { Recap, RangeRequest } from './recap'

export type ProviderId = 'youtube-music' | 'soundcloud'

export type LikeState = 'LIKE' | 'DISLIKE' | 'INDIFFERENT' | 'UNKNOWN'

export type RepeatMode = 'NONE' | 'ALL' | 'ONE'

/**
 * Full normalized player state. This is what the REST API returns, what the
 * WebSocket broadcasts and what every UI surface renders.
 * All volumes are integers on a 0..100 scale.
 */
export interface PlayerState {
  activeProvider: ProviderId
  hasTrack: boolean
  /** An advertisement is playing (title/artist then describe the ad, not a song). */
  isAd: boolean
  videoId: string
  title: string
  artist: string
  album: string
  artworkUrl: string
  /** Track duration in seconds (0 when unknown). */
  duration: number
  /** Playback position in seconds. */
  currentTime: number
  isPlaying: boolean
  /** 0..100 integer. */
  volume: number
  isMuted: boolean
  likeState: LikeState
  shuffle: boolean
  repeat: RepeatMode
  /** Epoch ms of the last update. */
  updatedAt: number
}

export type PlayerStateKey = keyof PlayerState

/** Snapshot emitted by the in-page bridge (provider-agnostic subset of PlayerState). */
export interface PageSnapshot {
  hasTrack: boolean
  isAd: boolean
  videoId: string
  title: string
  artist: string
  album: string
  artworkUrl: string
  duration: number
  currentTime: number
  isPlaying: boolean
  volume: number
  isMuted: boolean
  likeState: LikeState
  shuffle: boolean
  repeat: RepeatMode
}

/** Commands understood by the in-page bridge. */
export type BridgeCommand =
  | { type: 'snapshot' }
  | { type: 'play' }
  | { type: 'pause' }
  | { type: 'toggle' }
  | { type: 'next' }
  | { type: 'previous' }
  | { type: 'setVolume'; volume: number }
  | { type: 'mute' }
  | { type: 'unmute' }
  | { type: 'like' }
  | { type: 'dislike' }
  | { type: 'seek'; time: number }
  | { type: 'shuffle' }
  | { type: 'repeat' }

export type SettingValue = string | number | boolean

export type SettingField =
  | { type: 'boolean'; key: string; label: string; description?: string }
  | { type: 'number'; key: string; label: string; description?: string; min?: number; max?: number; step?: number }
  | { type: 'range'; key: string; label: string; description?: string; min: number; max: number; step?: number; unit?: string }
  | { type: 'text'; key: string; label: string; description?: string; placeholder?: string; secret?: boolean }
  | { type: 'select'; key: string; label: string; description?: string; options: { value: string; label: string }[] }
  | { type: 'action'; key: string; label: string; description?: string; actionId: string }
  | { type: 'section'; key: string; label: string }

export interface PluginInfo {
  id: string
  name: string
  description: string
  enabled: boolean
  settings: Record<string, SettingValue>
  fields: SettingField[]
  /** Free-form status published by the plugin (e.g. port, connected clients). */
  status: Record<string, SettingValue>
}

export interface GeneralSettings {
  mediaKeys: 'native' | 'global'
  launchAtLogin: boolean
  checkForUpdates: boolean
  /** GPU rasterisation / compositing. Applied at launch (restart needed); turn off to compare GPU-process cost. */
  hardwareAcceleration: boolean
  /** Cancels YouTube's logging / analytics beacons (never playback, history, likes or playlists). Applies immediately. */
  blockTelemetry: boolean
}

export interface LyricWord {
  /** Start time in seconds. */
  time: number
  /** Word or syllable text, including any trailing space. */
  text: string
}

export interface LyricLine {
  /** Start time in seconds; -1 for unsynced (plain) lyrics. */
  time: number
  text: string
  /** When the line stops being sung (seconds), if the source says so. */
  end?: number
  /** Word / syllable timing (enhanced LRC). Absent for line-level lyrics. */
  words?: LyricWord[]
  /** `words` were estimated from the line timing rather than provided by the source. */
  synthetic?: boolean
}

export interface LyricsPayload {
  status: 'idle' | 'loading' | 'synced' | 'plain' | 'none' | 'offline'
  source: 'lrclib' | 'ytm' | 'cache' | ''
  key: string
  title: string
  artist: string
  lines: LyricLine[]
}

export type LyricsMode = 'panel' | 'full'

export interface CommandInfo {
  id: string
  title: string
  group: string
  keywords: string
}

/** Back/forward availability of the YouTube Music view (the desktop shell has no address bar). */
export interface NavState {
  canGoBack: boolean
  canGoForward: boolean
}

/** Which small panel the popover overlay shows (opened from the player bar or the palette). */
export type PopoverKind = 'eq' | 'sleep' | 'pair'

/** A device asking to pair (shown in the confirmation panel). */
export interface PairPrompt {
  id: string
  client: string
  code: string
}

export interface UpdateStatus {
  state: 'idle' | 'unsupported' | 'checking' | 'none' | 'available' | 'downloading' | 'downloaded' | 'error'
  message?: string
  /** The newer version, once one was found. */
  version?: string
  percent?: number
  /** The version that is running now. */
  currentVersion?: string
  /** Release notes of the newer version, as plain text. */
  notes?: string
  /** Portable build: it cannot replace itself, so "update" means downloading the new portable exe in the browser. */
  portable?: boolean
  /** The installed build can download and install the update by itself (not portable, not a dev run). */
  canInstall?: boolean
  /** Something went wrong (or Windows may block a silent install): the browser download of the installer is offered. */
  fallback?: boolean
  /** When the last check finished (ms since epoch). */
  checkedAt?: number
}

export type PlayerCommandName =
  | 'play'
  | 'pause'
  | 'toggle-play'
  | 'next'
  | 'previous'
  | 'volume'
  | 'volume-up'
  | 'volume-down'
  | 'mute'
  | 'unmute'
  | 'toggle-mute'
  | 'like'
  | 'dislike'
  | 'seek'
  | 'shuffle'
  | 'repeat'

export interface CookieImportResult {
  ok: boolean
  imported: number
  skipped: number
  message: string
}

/** Result of the Recap window's "Import Takeout History" button. */
export interface ImportOutcome {
  ok: boolean
  message: string
}

export interface ShellApi {
  platform: string
  versions: { electron: string; chrome: string; node: string }
  version: string
  window: {
    minimize(): void
    toggleMaximize(): void
    close(): void
    isMaximized(): Promise<boolean>
    onMaximizedChange(cb: (maximized: boolean) => void): () => void
    /** Optional tab id ("account" ...); unknown values are ignored by main. */
    openSettings(tab?: string): void
    closeSettings(): void
    toggleMiniPlayer(): void
    hideMiniPlayer(): void
    setMiniPlayerPinned(pinned: boolean): void
    /** Compact bar (340x110) or square album-art card. */
    setMiniPlayerMode(mode: 'compact' | 'card'): void
    /** Main asks the settings page to switch tab (e.g. after a blocked sign-in). */
    onShowTab(cb: (tab: string) => void): () => void
    /** Tab requested before the settings page finished loading, if any. */
    takeSettingsTab(): Promise<string | null>
  }
  player: {
    getState(): Promise<PlayerState>
    onState(cb: (state: PlayerState) => void): () => void
    command(name: PlayerCommandName, arg?: number): Promise<void>
  }
  plugins: {
    list(): Promise<PluginInfo[]>
    setEnabled(id: string, enabled: boolean): Promise<void>
    setSettings(id: string, patch: Record<string, SettingValue>): Promise<void>
    runAction(id: string, actionId: string): Promise<void>
    /** The real value of one secret setting (Settings window only; every other window only ever sees a mask). */
    revealSecret(id: string, key: string): Promise<string>
    onChanged(cb: (plugins: PluginInfo[]) => void): () => void
  }
  general: {
    get(): Promise<GeneralSettings>
    set(patch: Partial<GeneralSettings>): Promise<GeneralSettings>
  }
  account: {
    /** Asks for confirmation, then signs out + clears all site data. Resolves true when done. */
    signOut(): Promise<boolean>
    clearCache(): Promise<void>
    /** Opens https://music.youtube.com in the user's normal default browser (no flags, no profile tricks). */
    openInBrowser(): Promise<void>
    /** Opens the Google sign-in window (shares the music view's session) and reloads YouTube Music once signed in. */
    signIn(): Promise<void>
    /** Backup sign-in: imports exported youtube.com / google.com cookies, then reloads YouTube Music. */
    importCookies(text: string): Promise<CookieImportResult>
  }
  backup: {
    /** Opens a save dialog and writes the settings file. Resolves with a message for the user. */
    export(): Promise<string>
    /** Opens a file dialog, validates and (after confirmation) applies a settings file. */
    import(): Promise<string>
  }
  nav: {
    back(): void
    forward(): void
    getState(): Promise<NavState>
    onState(cb: (state: NavState) => void): () => void
  }
  popover: {
    /** Kind requested before the page finished loading, or the current one. */
    getKind(): Promise<PopoverKind | null>
    onShow(cb: (kind: PopoverKind) => void): () => void
    close(): void
    /** The pairing request waiting for an answer, if any. */
    getPairPrompt(): Promise<PairPrompt | null>
    /** Allow or deny the pending pairing request (denying is also what closing the panel does). */
    answerPairing(id: string, allow: boolean): void
  }
  palette: {
    open(): void
    list(): Promise<CommandInfo[]>
    run(id: string, arg?: string): Promise<void>
    close(): void
    /** Fired each time the palette is (re)opened. */
    onShow(cb: () => void): () => void
  }
  viz?: { onFrame(cb: (bands: number[]) => void): () => void }
  lyrics: {
    getCurrent(): Promise<LyricsPayload>
    onUpdate(cb: (payload: LyricsPayload) => void): () => void
    toggle(): void
    close(): void
  }
  appearance: {
    /** CSS variables (`--color-*`) the active theme sets on our own windows. */
    getVars(): Promise<Record<string, string>>
    onVars(cb: (vars: Record<string, string>) => void): () => void
  }
  recap: {
    /** Stats for a timeframe, computed in main on demand (nothing is loaded until the Recap is opened). */
    query(range: RangeRequest): Promise<Recap | null>
    /** Opens a file dialog for Google Takeout's watch-history.json and merges it into the local history. */
    importTakeout(): Promise<ImportOutcome>
    close(): void
  }
  updates: {
    getStatus(): Promise<UpdateStatus>
    check(): Promise<UpdateStatus>
    /** Download the found update (installed build) or open the new portable exe's download (portable build). */
    download(): Promise<UpdateStatus>
    /** Restart and install an update that finished downloading. */
    install(): Promise<UpdateStatus>
    /** Fallback: open the newest Setup / Portable installer from GitHub Releases in the default browser. */
    openInstaller(): Promise<boolean>
    onStatus(cb: (status: UpdateStatus) => void): () => void
  }
}
