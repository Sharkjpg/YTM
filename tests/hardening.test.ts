import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { NEVER_EXPORT } from '../src/main/backup'
import { CommandRegistry } from '../src/main/commands'
import { COMMAND_ID } from '../src/main/commands'
import type { SecretBox } from '../src/main/security/secret-box'
import { ENC_PREFIX, collectSecretKeys } from '../src/main/settings/secrets'
import { SettingsStore } from '../src/main/settings/store'
import { isDeviceId, parseAudioOutputs, parsePlaylists } from '../src/shared/palette'
import { builtinPlugins } from '../src/plugins/registry'
import { SleepTimer } from '../src/plugins/sleep-timer/timer'

/** Reversible fake "keychain": a marker plus base64-free bytes, so tests can tell ciphertext from plain text. */
const fakeCrypto = (available = true): SecretBox => ({
  isAvailable: () => Promise.resolve(available),
  encrypt: (plain) => Promise.resolve(Buffer.from('K:' + plain)),
  decrypt: (cipher) => {
    const text = cipher.toString()
    return text.startsWith('K:') ? Promise.resolve(text.slice(2)) : Promise.reject(new Error('bad ciphertext'))
  }
})

const tmpFile = (): string => join(mkdtempSync(join(tmpdir(), 'ytmd-settings-')), 'settings.json')
const SECRETS = { scrobbler: ['listenbrainzToken'], 'stream-deck-api': ['token'] }

describe('secrets at rest', () => {
  it('derives the secret keys from the plugin field declarations', () => {
    const keys = collectSecretKeys(builtinPlugins)
    expect(keys['stream-deck-api']).toContain('token')
    expect(keys['scrobbler']).toEqual(expect.arrayContaining(['listenbrainzToken', 'lastfmApiKey', 'lastfmSecret', 'lastfmPassword', 'lastfmSession']))
  })

  it('every secret setting is also excluded from settings backups (no drift)', () => {
    for (const [id, keys] of Object.entries(collectSecretKeys(builtinPlugins))) {
      for (const key of keys) expect(NEVER_EXPORT[id] ?? [], `${id}.${key}`).toContain(key)
    }
  })

  it('writes secrets encrypted and reads them back as plain text', async () => {
    const file = tmpFile()
    const a = new SettingsStore(file, SECRETS)
    await a.unlockSecrets(fakeCrypto())
    a.setPlugin('stream-deck-api', { settings: { token: 'TOP-SECRET', port: 26538 } })
    await a.flush()
    const onDisk = readFileSync(file, 'utf8')
    expect(onDisk).not.toContain('TOP-SECRET')
    expect(onDisk).toContain(ENC_PREFIX)
    expect(onDisk).toContain('26538') // non-secret values stay readable

    const b = new SettingsStore(file, SECRETS)
    await b.unlockSecrets(fakeCrypto())
    expect(b.getPlugin('stream-deck-api').settings?.token).toBe('TOP-SECRET')
  })

  it('migrates legacy plain-text secrets on first unlock', async () => {
    const file = tmpFile()
    writeFileSync(file, JSON.stringify({ version: 1, general: {}, plugins: { scrobbler: { settings: { listenbrainzToken: 'LEGACY-TOKEN' } } } }))
    const store = new SettingsStore(file, SECRETS)
    await store.unlockSecrets(fakeCrypto())
    expect(store.getPlugin('scrobbler').settings?.listenbrainzToken).toBe('LEGACY-TOKEN') // plain in memory
    await store.flush()
    expect(readFileSync(file, 'utf8')).not.toContain('LEGACY-TOKEN') // encrypted on disk
  })

  it('hides (never crashes on) a value that cannot be decrypted, but keeps its ciphertext on disk', async () => {
    const file = tmpFile()
    const cipher = ENC_PREFIX + 'not-from-this-machine'
    writeFileSync(file, JSON.stringify({ version: 1, general: {}, plugins: { scrobbler: { settings: { listenbrainzToken: cipher, other: 1 } } } }))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const store = new SettingsStore(file, SECRETS)
    await store.unlockSecrets(fakeCrypto())
    expect(store.getPlugin('scrobbler').settings?.listenbrainzToken).toBe('')
    store.setPlugin('scrobbler', { settings: { other: 2 } }) // another setting changes: the secret is still kept
    await store.flush()
    expect(JSON.parse(readFileSync(file, 'utf8')).plugins.scrobbler.settings).toEqual({ listenbrainzToken: cipher, other: 2 })
    store.setPlugin('scrobbler', { settings: { listenbrainzToken: 'NEW' } }) // a new value replaces it
    await store.flush()
    const after = readFileSync(file, 'utf8')
    expect(after).not.toContain('not-from-this-machine')
    expect(after).not.toContain('NEW')
    const reread = new SettingsStore(file, SECRETS)
    await reread.unlockSecrets(fakeCrypto())
    expect(reread.getPlugin('scrobbler').settings?.listenbrainzToken).toBe('NEW')
    warn.mockRestore()
  })

  it('flushSync writes a pending change at once, never a secret in clear text', async () => {
    const file = tmpFile()
    const store = new SettingsStore(file, SECRETS)
    await store.unlockSecrets(fakeCrypto())
    expect(store.flushSync()).toBe(true) // nothing pending
    store.setPlugin('stream-deck-api', { settings: { token: 'TOP-SECRET', port: 1 } })
    expect(store.flushSync()).toBe(false) // the new token is not encrypted yet: left to the async flush
    await store.flush()
    store.setPlugin('stream-deck-api', { settings: { port: 2 } })
    expect(store.flushSync()).toBe(true) // the token's ciphertext is known: written synchronously
    const onDisk = readFileSync(file, 'utf8')
    expect(onDisk).not.toContain('TOP-SECRET')
    expect(JSON.parse(onDisk).plugins['stream-deck-api'].settings.port).toBe(2)
    const reread = new SettingsStore(file, SECRETS)
    await reread.unlockSecrets(fakeCrypto())
    expect(reread.getPlugin('stream-deck-api').settings?.token).toBe('TOP-SECRET')
  })

  it('keeps encrypted secrets intact when the keychain is unavailable for a run', async () => {
    const file = tmpFile()
    const first = new SettingsStore(file, SECRETS)
    await first.unlockSecrets(fakeCrypto())
    first.setPlugin('stream-deck-api', { settings: { token: 'TOP-SECRET' } })
    await first.flush()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const locked = new SettingsStore(file, SECRETS)
    await locked.unlockSecrets(fakeCrypto(false))
    expect(locked.getPlugin('stream-deck-api').settings?.token).toBe('')
    locked.setGeneral({ launchAtLogin: true })
    await locked.flush()
    warn.mockRestore()
    const later = new SettingsStore(file, SECRETS)
    await later.unlockSecrets(fakeCrypto())
    expect(later.getPlugin('stream-deck-api').settings?.token).toBe('TOP-SECRET')
  })

  it('never loses a secret when OS encryption is unavailable', async () => {
    const file = tmpFile()
    writeFileSync(file, JSON.stringify({ version: 1, general: {}, plugins: { scrobbler: { settings: { listenbrainzToken: 'KEEP-ME' } } } }))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const store = new SettingsStore(file, SECRETS)
    await store.unlockSecrets(fakeCrypto(false))
    await store.flush()
    expect(readFileSync(file, 'utf8')).toContain('KEEP-ME')
    warn.mockRestore()
  })
})

describe('palette data scraped from the page is validated', () => {
  it('keeps only well-formed playlist entries', () => {
    const json = JSON.stringify([
      { browseId: 'VLPLabc123', title: '  Only   Mac ' },
      { browseId: 'VLPLabc123', title: 'duplicate id' },
      { browseId: 'FEmusic_home', title: 'not a playlist' },
      { browseId: 'VL../../x', title: 'bad charset' },
      { browseId: 'VLPLzzz', title: '' },
      { browseId: 'VLPLctl', title: 'a\u0000b\u001fc' },
      'junk',
      null
    ])
    expect(parsePlaylists(json)).toEqual([
      { browseId: 'VLPLabc123', title: 'Only Mac' },
      { browseId: 'VLPLctl', title: 'a b c' }
    ])
    expect(parsePlaylists('not json')).toEqual([])
    expect(parsePlaylists({ not: 'a string' })).toEqual([])
    expect(parsePlaylists('x'.repeat(50_000))).toEqual([])
  })

  it('caps the playlist list at 60 entries', () => {
    const many = Array.from({ length: 200 }, (_, i) => ({ browseId: `VLPL${i}`, title: `List ${i}` }))
    expect(parsePlaylists(JSON.stringify(many))).toHaveLength(60)
  })

  it('accepts only sane audio output ids and labels them', () => {
    expect(isDeviceId('default')).toBe(true)
    expect(isDeviceId('a512878c7dd0ed3ef8d5fa0e')).toBe(true)
    expect(isDeviceId('"); alert(1); ("')).toBe(false)
    expect(isDeviceId('')).toBe(false)
    expect(isDeviceId('x'.repeat(300))).toBe(false)
    const out = parseAudioOutputs(
      JSON.stringify([
        { id: 'default', label: '' },
        { id: 'abc123', label: 'Speakers (Realtek)' },
        { id: 'abc123', label: 'dup' },
        { id: "evil'quote", label: 'bad id' }
      ])
    )
    expect(out).toEqual([
      { id: 'default', label: 'System default' },
      { id: 'abc123', label: 'Speakers (Realtek)' }
    ])
  })

  it('every generated command id satisfies the registry id rules', () => {
    for (const id of ['playlist:0', 'playlist:59', 'audio:output:0', 'audio:output:19', 'app:equalizer', 'app:sleep-panel', 'nav:back', 'nav:forward', 'playback:shuffle', 'playback:repeat']) {
      expect(COMMAND_ID.test(id), id).toBe(true)
    }
  })
})

describe('CommandRegistry.refresh', () => {
  it('runs refreshers before listing, survives a failing one, and never hangs on a slow one', async () => {
    const reg = new CommandRegistry()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    reg.onBeforeList(() => {
      reg.register([{ id: 'dyn:one', title: 'Dynamic one', group: 'Dyn', run: () => undefined }])
    })
    reg.onBeforeList(() => {
      throw new Error('boom')
    })
    const off = reg.onBeforeList(() => new Promise<void>(() => undefined)) // never settles
    const started = Date.now()
    await reg.refresh(60)
    expect(Date.now() - started).toBeLessThan(1000)
    expect(reg.list().map((c) => c.id)).toContain('dyn:one')
    off()
    warn.mockRestore()
  })
})

describe('sleep timer finish hook', () => {
  it('calls onFinish once, after pausing and restoring the volume', () => {
    let now = 0
    const calls: string[] = []
    const timer = new SleepTimer(
      {
        now: () => now,
        getState: () => ({ videoId: 'a', duration: 200, currentTime: 10, volume: 80 }),
        setVolume: (v) => void calls.push(`vol:${v}`),
        pause: () => void calls.push('pause'),
        onFinish: () => calls.push('finish')
      },
      10
    )
    timer.start({ kind: 'minutes', minutes: 1 })
    now = 61_000
    timer.tick()
    timer.tick()
    expect(calls.filter((c) => c === 'finish')).toHaveLength(1)
    expect(calls.indexOf('pause')).toBeLessThan(calls.indexOf('finish'))
    expect(calls[calls.length - 1]).toBe('finish')
  })

  it('a throwing follow-up action cannot break the timer', () => {
    let now = 0
    const timer = new SleepTimer({
      now: () => now,
      getState: () => ({ videoId: 'a', duration: 200, currentTime: 10, volume: 50 }),
      setVolume: () => undefined,
      pause: () => undefined,
      onFinish: () => {
        throw new Error('window already gone')
      }
    })
    timer.start({ kind: 'minutes', minutes: 1 })
    now = 120_000
    expect(() => timer.tick()).not.toThrow()
    expect(timer.status().active).toBe(false)
  })
})

describe('source-level hardening guards', () => {
  const read = (p: string): string => readFileSync(join(__dirname, '..', p), 'utf8')

  it('the YouTube session can never be granted microphone / camera capture', () => {
    const src = read('src/main/index.ts')
    const set = /const allowed = new Set\(\[([^\]]*)\]\)/.exec(src)![1]
    expect(set).not.toMatch(/['"]media['"]/)
    expect(src).toMatch(/setPermissionRequestHandler\(\(_wc, permission, callback\) => callback\(allowed\.has\(permission\)\)\)/)
  })

  it('the shipped renderer CSP allows no unsafe-eval, no inline script and no network in production', () => {
    const html = read('src/renderer/index.html')
    const csp = /Content-Security-Policy"\s+content="([^"]+)"/.exec(html)![1]
    expect(csp).toMatch(/script-src 'self'(;|$)/)
    expect(csp).not.toMatch(/unsafe-eval/)
    expect(csp).toMatch(/object-src 'none'/)
    expect(csp).toMatch(/frame-src 'none'/)
    expect(read('electron.vite.config.ts')).toMatch(/strictProductionCsp/)
  })

  it('the control API requires a bearer token by default', () => {
    expect(read('src/plugins/stream-deck-api/index.ts')).toMatch(/requireToken:\s*true/)
  })

  it('window views explicitly disable <webview>', () => {
    expect(read('src/main/windows/window-manager.ts').match(/webviewTag:\s*false/g)?.length).toBeGreaterThanOrEqual(2)
  })

  it('redirects of the music view are checked against the allowlist', () => {
    expect(read('src/main/session/navigation-guard.ts')).toMatch(/will-redirect[\s\S]*isFirstPartyUrl\(event\.url\)/)
  })
})
