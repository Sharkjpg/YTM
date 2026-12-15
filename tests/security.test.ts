import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  assetUrlFor,
  hasAllowedImageExtension,
  isFirstPartyUrl,
  isPlainObject,
  isPlayerCommand,
  isPluginId,
  isSafeExternalUrl,
  parseAssetUrl,
  parseNumberInRange,
  resolveInside,
  sanitizeFileName,
  sanitizeGeneralPatch,
  sanitizeImageUrl,
  sanitizeSnapshot
} from '../src/main/security/validators'

describe('isSafeExternalUrl (shell.openExternal allow-list)', () => {
  it('allows plain https URLs', () => {
    expect(isSafeExternalUrl('https://example.com/path?q=1#x')).toBe(true)
    expect(isSafeExternalUrl('https://music.youtube.com/watch?v=abc')).toBe(true)
  })

  it.each([
    'http://example.com',
    'file:///C:/Windows/System32/cmd.exe',
    'javascript:alert(1)',
    'cmd:/c calc',
    'ms-msdt:/id PCWDiagnostic',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:msgbox(1)',
    'ftp://example.com',
    '\\\\server\\share\\file.exe',
    'https://user:pass@example.com',
    'https://',
    'https://exa mple.com',
    'https://example.com/\u0000',
    'https://example.com/\nfoo',
    '',
    '   ',
    'not a url'
  ])('blocks %j', (url) => {
    expect(isSafeExternalUrl(url)).toBe(false)
  })

  it('blocks non-strings and oversized input', () => {
    expect(isSafeExternalUrl(undefined)).toBe(false)
    expect(isSafeExternalUrl(42)).toBe(false)
    expect(isSafeExternalUrl({ toString: () => 'https://example.com' })).toBe(false)
    expect(isSafeExternalUrl('https://example.com/' + 'a'.repeat(3000))).toBe(false)
  })
})

describe('isFirstPartyUrl (in-app navigation)', () => {
  it('only https on YouTube hosts (plus the consent page); Google sign-in and every other Google host are NOT in-app', () => {
    expect(isFirstPartyUrl('https://music.youtube.com/')).toBe(true)
    expect(isFirstPartyUrl('https://www.youtube.com/watch?v=abc')).toBe(true)
    expect(isFirstPartyUrl('https://consent.google.com/ml?continue=x')).toBe(true)
    expect(isFirstPartyUrl('https://accounts.google.com/signin')).toBe(false)
    expect(isFirstPartyUrl('https://support.google.com/youtubemusic')).toBe(false)
    expect(isFirstPartyUrl('https://lh3.googleusercontent.com/x')).toBe(false)
    expect(isFirstPartyUrl('https://user:pw@music.youtube.com/')).toBe(false)
    expect(isFirstPartyUrl('javascript:alert(1)')).toBe(false)
    expect(isFirstPartyUrl('http://music.youtube.com/')).toBe(false)
    expect(isFirstPartyUrl('https://youtube.com.evil.example/')).toBe(false)
    expect(isFirstPartyUrl('https://evilyoutube.com/')).toBe(false)
    expect(isFirstPartyUrl('file:///etc/passwd')).toBe(false)
  })
})

describe('sanitizeFileName', () => {
  it('strips directories, control chars and dangerous characters', () => {
    expect(sanitizeFileName('..\\..\\Windows\\evil.png')).toBe('evil.png')
    expect(sanitizeFileName('../../etc/passwd')).toBe('passwd')
    expect(sanitizeFileName('my:bad*name?.png')).toBe('mybadname.png')
    expect(sanitizeFileName('.hidden.png')).toBe('hidden.png')
    expect(sanitizeFileName('trailing. . ')).toBe('trailing')
    expect(sanitizeFileName('a\u0000b.png')).toBe('ab.png')
  })
  it('rejects empty and reserved Windows device names', () => {
    for (const n of ['', '   ', '...', 'CON', 'nul.png', 'COM1.txt', 'lpt9', undefined, 5]) {
      expect(sanitizeFileName(n as unknown)).toBe('')
    }
  })
  it('limits length but keeps the extension', () => {
    const out = sanitizeFileName('x'.repeat(300) + '.png')
    expect(out.length).toBeLessThanOrEqual(120)
    expect(out.endsWith('.png')).toBe(true)
  })
})

describe('resolveInside (path traversal protection)', () => {
  // resolve() so the base is absolute on Linux too (there 'C:' is just a relative folder name)
  const base = resolve(join('C:', 'Users', 'me', 'AppData', 'ytm', 'backgrounds'))
  it('returns paths inside the base directory', () => {
    expect(resolveInside(base, 'a.png')).toBe(join(base, 'a.png'))
    expect(resolveInside(base, 'sub', 'b.png')).toBe(join(base, 'sub', 'b.png'))
  })
  it.each([
    ['..', 'x.png'],
    ['..\\..\\secret.txt'],
    ['../../secret.txt'],
    ['C:\\Windows\\win.ini'],
    ['\\\\server\\share\\x.png'],
    ['/etc/passwd'],
    ['a/../../b.png'],
    ['x\u0000.png'],
    ['']
  ])('rejects %j', (...segments) => {
    expect(resolveInside(base, ...segments)).toBeNull()
  })
  it('does not treat a sibling with the same prefix as inside', () => {
    expect(resolveInside(base, '..', 'backgrounds-evil', 'a.png')).toBeNull()
  })
})

describe('app-asset:// URL parsing', () => {
  it('accepts clean image URLs and round-trips assetUrlFor', () => {
    expect(parseAssetUrl('app-asset://backgrounds/cat.png')).toBe('cat.png')
    expect(parseAssetUrl(assetUrlFor('my photo (1).jpg'))).toBe('my photo (1).jpg')
  })
  it.each([
    'app-asset://backgrounds/../secret.png',
    'app-asset://backgrounds/%2e%2e%2fsecret.png',
    'app-asset://backgrounds/..%5Csecret.png',
    'app-asset://backgrounds/sub/cat.png',
    'app-asset://backgrounds/cat.exe',
    'app-asset://backgrounds/cat.png?x=1',
    'app-asset://backgrounds/cat.png#x',
    'app-asset://other/cat.png',
    'app-asset://backgrounds/',
    'app-asset://backgrounds/%00.png',
    'app-asset://backgrounds/CON.png',
    'file:///C:/cat.png',
    'https://backgrounds/cat.png',
    'garbage'
  ])('rejects %j', (url) => {
    expect(parseAssetUrl(url)).toBeNull()
  })
  it('only allows image extensions', () => {
    for (const ok of ['a.png', 'a.JPG', 'a.jpeg', 'a.webp', 'a.gif', 'a.avif']) expect(hasAllowedImageExtension(ok)).toBe(true)
    for (const bad of ['a.svg', 'a.html', 'a.exe', 'a.png.exe', 'a']) expect(hasAllowedImageExtension(bad)).toBe(false)
  })
})

describe('IPC input validation', () => {
  it('sanitizeGeneralPatch keeps only known keys with exact types', () => {
    expect(sanitizeGeneralPatch({ mediaKeys: 'global', launchAtLogin: true, checkForUpdates: false })).toEqual({
      mediaKeys: 'global',
      launchAtLogin: true,
      checkForUpdates: false
    })
    expect(sanitizeGeneralPatch({ hardwareAcceleration: false, blockTelemetry: false })).toEqual({ hardwareAcceleration: false, blockTelemetry: false })
    expect(sanitizeGeneralPatch({ hardwareAcceleration: 'no', blockTelemetry: 0 })).toEqual({})
    expect(sanitizeGeneralPatch({ mediaKeys: 'rm -rf', launchAtLogin: 'yes', evil: 1, __proto__: { x: 1 } })).toEqual({})
    expect(sanitizeGeneralPatch(null)).toEqual({})
    expect(sanitizeGeneralPatch('x')).toEqual({})
    expect(sanitizeGeneralPatch([1])).toEqual({})
  })
  it('validates plugin ids, commands, numbers and plain objects', () => {
    expect(isPluginId('stream-deck-api')).toBe(true)
    for (const bad of ['', 'Has Space', '../x', 'A', 'x'.repeat(41), 5, null]) expect(isPluginId(bad)).toBe(false)
    expect(isPlayerCommand('toggle-play')).toBe(true)
    expect(isPlayerCommand('seek')).toBe(true)
    expect(isPlayerCommand('eval')).toBe(false)
    expect(isPlayerCommand(undefined)).toBe(false)
    expect(parseNumberInRange(5, 0, 10)).toBe(5)
    expect(parseNumberInRange('5', 0, 10)).toBeNull()
    expect(parseNumberInRange(NaN, 0, 10)).toBeNull()
    expect(parseNumberInRange(11, 0, 10)).toBeNull()
    expect(isPlainObject({})).toBe(true)
    expect(isPlainObject([])).toBe(false)
    expect(isPlainObject(new Map())).toBe(false)
    expect(isPlainObject(null)).toBe(false)
  })
})

describe('sanitizeSnapshot (untrusted data from the web page)', () => {
  const good = {
    hasTrack: true,
    isAd: false,
    videoId: 'dQw4w9WgXcQ',
    title: 'Song',
    artist: 'Artist',
    album: 'Album',
    artworkUrl: 'https://lh3.googleusercontent.com/x=w544-h544',
    duration: 200,
    currentTime: 12.3,
    isPlaying: true,
    volume: 40,
    isMuted: false,
    likeState: 'LIKE',
    shuffle: true,
    repeat: 'ALL'
  }

  it('passes well-formed data through', () => {
    expect(sanitizeSnapshot(good)).toEqual(good)
  })

  it('rebuilds hostile data with strict types and ranges', () => {
    const s = sanitizeSnapshot({
      ...good,
      title: 'x'.repeat(5000) + '\u0000\n',
      videoId: '<script>alert(1)</script>',
      artworkUrl: 'javascript:alert(1)',
      volume: 9999,
      duration: -5,
      currentTime: Infinity,
      likeState: 'HACKED',
      shuffle: 'yes',
      repeat: 'HACKED',
      isPlaying: 'yes',
      extra: { polluted: true }
    })!
    expect(s.title.length).toBeLessThanOrEqual(300)
    expect(s.title).not.toMatch(/[\u0000\n]/)
    expect(s.videoId).toBe('')
    expect(s.artworkUrl).toBe('')
    expect(s.volume).toBe(100)
    expect(s.duration).toBe(0)
    expect(s.currentTime).toBe(0)
    expect(s.likeState).toBe('UNKNOWN')
    expect(s.repeat).toBe('NONE')
    expect(s.shuffle).toBe(false)
    expect(s.isPlaying).toBe(false)
    expect('extra' in s).toBe(false)
  })

  it('rejects non-objects', () => {
    for (const bad of [null, undefined, 5, 'x', [1, 2]]) expect(sanitizeSnapshot(bad)).toBeNull()
  })

  it('sanitizeImageUrl allows https only', () => {
    expect(sanitizeImageUrl('https://i.ytimg.com/a.jpg')).toBe('https://i.ytimg.com/a.jpg')
    expect(sanitizeImageUrl('http://i.ytimg.com/a.jpg')).toBe('')
    expect(sanitizeImageUrl('data:image/png;base64,AAAA')).toBe('')
  })
})

import { resolveAutoUpdater } from '../src/main/updater-interop'

describe('electron-updater interop', () => {
  it('finds the updater on the namespace or on default, and fails loudly otherwise', () => {
    const u = { checkForUpdates: () => 1 }
    expect(resolveAutoUpdater({ autoUpdater: u })).toBe(u)
    expect(resolveAutoUpdater({ default: { autoUpdater: u } })).toBe(u)
    expect(() => resolveAutoUpdater({})).toThrow(/not available/)
  })
})
