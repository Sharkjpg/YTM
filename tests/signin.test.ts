import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { isGoogleAuthUrl } from '../src/main/session/navigation-guard'
import { SIGN_IN_URL, hasSignInCookie, isSignInLandingUrl, isSignInRejectedUrl, isSignInWindowUrl } from '../src/main/session/auth-handoff'
import { MAX_COOKIE_IMPORT_BYTES, hasGoogleSession, parseCookieImport } from '../src/main/session/cookie-import'
import { buildChromeUserAgent, buildClientHintHeaders, buildFirefoxUserAgent, firefoxMajor, sanitizeRequestHeaders, signInModeOrder } from '../src/main/session/user-agent'

const V = '146.0.7680.153'
const root = join(__dirname, '..')
const src = (p: string): string => readFileSync(join(root, p), 'utf8')

describe('embedded-view fingerprint (YouTube Music view)', () => {
  it('UA major equals the running Chromium major, client hints carry the exact version', () => {
    expect(buildChromeUserAgent(V)).toContain('Chrome/146.0.0.0')
    const h = buildClientHintHeaders(V)
    expect(h['sec-ch-ua']).toContain('"Google Chrome";v="146"')
    expect(h['sec-ch-ua']).toContain('"Chromium";v="146"')
    expect(h['sec-ch-ua-full-version-list']).toContain(`"Google Chrome";v="${V}"`)
    expect(h['sec-ch-ua-full-version-list']).toContain(`"Chromium";v="${V}"`)
    expect(h['sec-ch-ua-platform']).toBe('"Windows"')
    expect(h['sec-ch-ua-mobile']).toBe('?0')
  })

  it('strips Electron / app brand tokens from every outgoing header', () => {
    const out = sanitizeRequestHeaders(
      {
        'User-Agent': 'Mozilla/5.0 YTM Desktop/0.2.0 Chrome/146.0.0.0 Electron/45.4.1 Safari/537.36',
        'sec-ch-ua': '"Electron";v="45", "YTM Desktop";v="0"',
        'Sec-CH-UA-Full-Version-List': '"Electron";v="45.4.1"',
        'sec-ch-ua-platform': '"Linux"',
        'sec-ch-ua-mobile': '?1'
      },
      V
    )
    expect(JSON.stringify(out)).not.toMatch(/Electron|YTM/i)
    expect(out['sec-ch-ua-platform']).toBe('"Windows"')
    expect(out['sec-ch-ua-mobile']).toBe('?0')
  })

  it('Chrome identity keeps the client hints; Firefox identity sends none and has no Chrome/Electron tokens', () => {
    const base = { 'User-Agent': 'Mozilla/5.0 Electron/45.4.1', 'sec-ch-ua': '"Chromium";v="146"', 'sec-ch-ua-platform': '"Linux"', Accept: '*/*' }
    const chrome = sanitizeRequestHeaders(base, V, 'chrome')
    expect(chrome['sec-ch-ua']).toContain('"Google Chrome";v="146"')
    const ff = sanitizeRequestHeaders(base, V, 'firefox')
    expect(Object.keys(ff).filter((k) => k.toLowerCase().startsWith('sec-ch-'))).toEqual([])
    expect(ff['User-Agent']).toMatch(/^Mozilla\/5\.0 \(Windows NT 10\.0; Win64; x64; rv:\d+\.0\) Gecko\/20100101 Firefox\/\d+\.0$/)
    expect(JSON.stringify(ff)).not.toMatch(/Electron|Chrome/i)
    expect(ff.Accept).toBe('*/*')
  })

  it('Firefox version follows the 4-week release train from Firefox 140 (2025-06-24)', () => {
    expect(firefoxMajor(Date.UTC(2025, 5, 24))).toBe(140)
    expect(firefoxMajor(Date.UTC(2025, 6, 21))).toBe(140)
    expect(firefoxMajor(Date.UTC(2025, 6, 22))).toBe(141)
    expect(firefoxMajor(Date.UTC(2020, 0, 1))).toBe(140) // never below the baseline
    expect(buildFirefoxUserAgent(Date.UTC(2026, 10, 28))).toBe('Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:158.0) Gecko/20100101 Firefox/158.0')
  })

  it('the sign-in window tries Firefox, then Chrome; YTMD_SIGNIN_UA can force one', () => {
    expect(signInModeOrder()).toEqual(['firefox', 'chrome'])
    expect(signInModeOrder('chrome')).toEqual(['chrome'])
    expect(signInModeOrder('firefox')).toEqual(['firefox'])
    expect(signInModeOrder('nonsense')).toEqual(['firefox', 'chrome'])
  })

  it('no automation / debugging switch is passed to Chromium and no debugger is attached anywhere', () => {
    expect(src('src/main/index.ts')).not.toMatch(/appendSwitch\(\s*'(?:[^']*automation[^']*|[^']*remote-debugging[^']*|[^']*inspect[^']*|disable-blink-features)'/i)
    for (const p of walk(join(root, 'src'))) expect(readFileSync(p, 'utf8'), p).not.toMatch(/\.debugger\.(attach|sendCommand)/)
  })
})

describe('Google web sign-in window', () => {
  it('only real sign-in hosts are diverted from the music view', () => {
    expect(isGoogleAuthUrl('https://accounts.google.com/v3/signin/identifier')).toBe(true)
    expect(isGoogleAuthUrl('https://accounts.youtube.com/accounts/SetSID')).toBe(true)
    expect(isGoogleAuthUrl('https://support.google.com/youtube')).toBe(false)
    expect(isGoogleAuthUrl('https://music.youtube.com/')).toBe(false)
    expect(isGoogleAuthUrl('http://accounts.google.com/')).toBe(false)
    expect(isGoogleAuthUrl('https://accounts.google.com.evil.example/')).toBe(false)
  })

  it('starts at the Google ServiceLogin page and continues to music.youtube.com', () => {
    expect(SIGN_IN_URL).toBe('https://accounts.google.com/ServiceLogin?continue=https://music.youtube.com/')
    expect(isSignInWindowUrl(SIGN_IN_URL)).toBe(true)
  })

  it('recognises Google\'s "may not be secure" rejection page', () => {
    expect(isSignInRejectedUrl('https://accounts.google.com/v3/signin/rejected?continue=https%3A%2F%2Fmusic.youtube.com%2F&dsh=S1')).toBe(true)
    expect(isSignInRejectedUrl('https://accounts.google.com/signin/oauth/deniedsigninrejected?x=1')).toBe(true)
    expect(isSignInRejectedUrl('https://accounts.google.com/v3/signin/identifier')).toBe(false)
    expect(isSignInRejectedUrl('https://evil.example/v3/signin/rejected')).toBe(false)
    expect(isSignInRejectedUrl('http://accounts.google.com/v3/signin/rejected')).toBe(false)
  })

  it('finishes only when the window lands back on https://music.youtube.com', () => {
    expect(isSignInLandingUrl('https://music.youtube.com/')).toBe(true)
    expect(isSignInLandingUrl('https://music.youtube.com/?cbrd=1')).toBe(true)
    expect(isSignInLandingUrl('https://accounts.google.com/ServiceLogin?continue=https://music.youtube.com/')).toBe(false)
    expect(isSignInLandingUrl('http://music.youtube.com/')).toBe(false)
    expect(isSignInLandingUrl('https://music.youtube.com.evil.example/')).toBe(false)
    expect(isSignInLandingUrl('not a url')).toBe(false)
  })

  it('the sign-in window stays on Google / YouTube hosts over https', () => {
    for (const ok of ['https://accounts.google.com/v3/signin', 'https://myaccount.google.com/', 'https://accounts.youtube.com/x', 'https://www.gstatic.com/a.js']) expect(isSignInWindowUrl(ok)).toBe(true)
    for (const bad of ['http://accounts.google.com/', 'https://accounts.google.com.evil.example/', 'https://evil.example/?u=accounts.google.com', 'https://user:pw@accounts.google.com/', 'javascript:alert(1)', 'file:///c:/x']) expect(isSignInWindowUrl(bad)).toBe(false)
  })

  it('recognises a signed-in session by its cookies', () => {
    expect(hasSignInCookie([{ name: 'SID', domain: '.google.com' }])).toBe(true)
    expect(hasSignInCookie([{ name: 'SAPISID', domain: '.youtube.com' }])).toBe(true)
    expect(hasSignInCookie([{ name: 'PREF', domain: '.youtube.com' }])).toBe(false)
    expect(hasSignInCookie([{ name: 'SID', domain: '.evil.example' }])).toBe(false)
    expect(hasSignInCookie([])).toBe(false)
  })

  it('wiring: same persist:ytm session, clean UA, auto-close + flush + reload; the OAuth device flow is gone', () => {
    const win = src('src/main/session/signin-window.ts')
    expect(win).toMatch(/session, \/\/ exactly the persist:ytm session/)
    expect(win).toContain('userAgentForMode(mode)')
    expect(win).not.toMatch(/\.debugger\./)
    expect(win).toContain('did-navigate-in-page')
    expect(win).toContain('did-navigate')
    expect(win).toContain('did-redirect-navigation')
    expect(win).toContain('cookies.flushStore()')
    expect(win).toContain('win.close()')
    const wm = src('src/main/windows/window-manager.ts')
    expect(wm).toMatch(/onGoogleAuth:\s*\(url\)\s*=>\s*\{[\s\S]*?this\.openSignIn\(\)/)
    expect(wm).toContain('session: session.fromPartition(YTM_PARTITION)')
    expect(wm).toMatch(/onSignedIn: \(\) => this\.reloadAfterAuth\('sign-in window'\)/)
    expect(existsSync(join(root, 'src/main/session/device-auth.ts'))).toBe(false)
    expect(src('src/main/session/navigation-guard.ts')).not.toMatch(/new BrowserWindow/)
  })
})

function walk(dir: string, out: string[] = []): string[] {
  for (const n of readdirSync(dir)) {
    const p = join(dir, n)
    if (statSync(p).isDirectory()) walk(p, out)
    else if (/\.(ts|tsx)$/.test(n)) out.push(p)
  }
  return out
}

describe('no remote-debugging browser launcher', () => {
  it('the app never spawns a browser or uses a remote debugging port', () => {
    const offenders = walk(join(root, 'src'))
      .filter((p) => /remote-debugging|child_process|msedge\.exe|chrome\.exe/.test(readFileSync(p, 'utf8')))
      .map((p) => p.replace(root, ''))
    expect(offenders).toEqual([])
    expect(existsSync(join(root, 'src/main/session/browser-signin.ts'))).toBe(false)
  })
})

describe('cookie import from DevTools "Copy as cURL" / Cookie header', () => {
  const now = 1_700_000_000
  const header = 'SID=abc; __Secure-3PAPISID=def; SAPISID=ghi; LOGIN_INFO=xyz; PREF=f6=40000000&tz=Europe.Berlin; SAPISID=ghi2'

  it('parses a cURL command (bash, Firefox/Windows and Chrome cmd styles)', () => {
    const bash = "curl 'https://music.youtube.com/youtubei/v1/browse?key=1' -H 'accept: */*' -H 'cookie: " + header + "' --data-raw '{}'"
    const win = 'curl "https://music.youtube.com/" -H "Cookie: ' + header + '" -H "accept: */*"'
    const cmd = 'curl ^"https://music.youtube.com/^" ^\n  -H ^"cookie: ' + header + '^" ^\n  --compressed'
    for (const text of [bash, win, cmd]) {
      const r = parseCookieImport(text, now)
      expect(r.error).toBeUndefined()
      expect(r.cookies.map((c) => c.name).sort()).toEqual(['LOGIN_INFO', 'PREF', 'SAPISID', 'SID', '__Secure-3PAPISID'])
      expect(r.cookies.every((c) => c.host === 'youtube.com' && c.domainCookie && c.secure)).toBe(true)
      expect(r.cookies.find((c) => c.name === 'SAPISID')!.value).toBe('ghi2') // last wins
      expect(r.cookies.find((c) => c.name === 'SID')!.httpOnly).toBe(true)
      expect(r.cookies.find((c) => c.name === 'SAPISID')!.httpOnly).toBe(false)
      expect(r.cookies.find((c) => c.name === 'PREF')!.value).toBe('f6=40000000&tz=Europe.Berlin')
      expect(hasGoogleSession(r.cookies)).toBe(true)
    }
  })

  it('parses a curl -b cookie jar string, a "Cookie:" line and a bare cookie string', () => {
    expect(parseCookieImport("curl 'https://music.youtube.com/' -b '" + header + "'", now).cookies).toHaveLength(5)
    expect(parseCookieImport('Cookie: ' + header, now).cookies).toHaveLength(5)
    expect(parseCookieImport(header, now).cookies).toHaveLength(5)
  })

  it('rejects text without cookies and hostile cookie values', () => {
    expect(parseCookieImport("curl 'https://music.youtube.com/' -H 'accept: */*'", now).error).toBeTruthy()
    expect(parseCookieImport('hello world', now).error).toBeTruthy()
    const r = parseCookieImport('SID=ok; bad name=x; evil=a b', now)
    expect(r.cookies.map((c) => c.name)).toEqual(['SID'])
  })
})

describe('cookie import (JSON / cookies.txt)', () => {
  const now = 1_700_000_000
  const future = now + 86400
  const json = (list: unknown[]): string => JSON.stringify(list)

  it('parses a Cookie-Editor style JSON export', () => {
    const r = parseCookieImport(
      json([
        { name: 'SID', value: 'abc', domain: '.google.com', path: '/', secure: false, httpOnly: false, sameSite: 'no_restriction', expirationDate: future, hostOnly: false },
        { name: '__Secure-3PSID', value: 'def', domain: '.youtube.com', path: '/', secure: true, httpOnly: true, sameSite: 'no_restriction', expirationDate: future * 1000 },
        { name: 'VISITOR_INFO1_LIVE', value: 'x', domain: 'music.youtube.com', hostOnly: true }
      ]),
      now
    )
    expect(r.error).toBeUndefined()
    expect(r.cookies).toHaveLength(3)
    const sid = r.cookies.find((c) => c.name === 'SID')!
    expect(sid).toMatchObject({ host: 'google.com', domainCookie: true, secure: false, sameSite: 'no_restriction', expirationDate: future })
    expect(r.cookies.find((c) => c.name === '__Secure-3PSID')!.expirationDate).toBe(future) // milliseconds normalised
    const visitor = r.cookies.find((c) => c.name === 'VISITOR_INFO1_LIVE')!
    expect(visitor).toMatchObject({ host: 'music.youtube.com', domainCookie: false })
    expect(visitor.expirationDate).toBeUndefined()
    expect(hasGoogleSession(r.cookies)).toBe(true)
  })

  it('parses Netscape cookies.txt including #HttpOnly_ lines', () => {
    const txt = [
      '# Netscape HTTP Cookie File',
      `#HttpOnly_.google.com\tTRUE\t/\tTRUE\t${future}\tSID\tabc`,
      `.youtube.com\tTRUE\t/\tTRUE\t${future}\tPREF\tf6=40000000`,
      'garbage line'
    ].join('\n')
    const r = parseCookieImport(txt, now)
    expect(r.cookies.map((c) => c.name)).toEqual(['SID', 'PREF'])
    expect(r.cookies[0].httpOnly).toBe(true)
    expect(r.skipped).toBe(1)
  })

  it('rejects foreign domains, bad names/values, expired and non-object entries', () => {
    const r = parseCookieImport(
      json([
        { name: 'SID', value: 'ok', domain: '.google.com', expirationDate: future },
        { name: 'SID', value: 'evil', domain: '.evil.example' },
        { name: 'SID', value: 'evil', domain: '.google.com.evil.example' },
        { name: 'bad name', value: 'x', domain: '.google.com' },
        { name: 'a', value: 'x;y', domain: '.google.com' },
        { name: 'a', value: 'x\ny', domain: '.google.com' },
        { name: 'old', value: 'x', domain: '.google.com', expirationDate: now - 10 },
        'string',
        null
      ]),
      now
    )
    expect(r.cookies.map((c) => c.value)).toEqual(['ok'])
    expect(r.skipped).toBe(8)
  })

  it('__Host- and __Secure- cookies get the attributes the browser requires', () => {
    const r = parseCookieImport(
      json([
        { name: '__Host-GAPS', value: 'v', domain: '.accounts.google.com', path: '/x', secure: false, hostOnly: false },
        { name: '__Secure-1PSID', value: 'v', domain: '.google.com', secure: false }
      ]),
      now
    )
    expect(r.cookies[0]).toMatchObject({ domainCookie: false, path: '/', secure: true })
    expect(r.cookies[1].secure).toBe(true)
  })

  it('gives clear errors and never throws', () => {
    for (const bad of [undefined, null, 5, '', '   ', '{"a":1}', '[1,2', 'x'.repeat(MAX_COOKIE_IMPORT_BYTES + 1), '[]', '[{"name":"a"}]']) {
      const r = parseCookieImport(bad, now)
      expect(r.error).toBeTruthy()
      expect(r.cookies).toEqual([])
    }
  })

  it('prototype-pollution style keys are inert', () => {
    const r = parseCookieImport('[{"name":"SID","value":"v","domain":".google.com","__proto__":{"polluted":1},"constructor":{"x":1}}]', now)
    expect(r.cookies).toHaveLength(1)
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
  })

  it('a non-Google cookie set does not count as a session', () => {
    const r = parseCookieImport(json([{ name: 'PREF', value: 'x', domain: '.youtube.com' }]), now)
    expect(hasGoogleSession(r.cookies)).toBe(false)
  })
})

describe('UA header rewriting cost', () => {
  it('only the music session rewrites every request; the default session (our own UI) just sets its UA', () => {
    const index = src('src/main/index.ts')
    expect(index).toMatch(/applyUserAgentToSession\(session\.defaultSession, \{ headers: false \}\)/)
    expect(index).toMatch(/applyUserAgentToSession\(ytmSession\)/)
  })

  it('the precomputed headers follow the version asked for and stay identical between requests', () => {
    const a = sanitizeRequestHeaders({ Accept: '*/*' }, V)
    expect(sanitizeRequestHeaders({ Accept: '*/*' }, V)).toEqual(a)
    expect(a['User-Agent']).toBe(buildChromeUserAgent(V))
    expect(a['sec-ch-ua']).toBe(buildClientHintHeaders(V)['sec-ch-ua'])
    const b = sanitizeRequestHeaders({}, '147.0.1.2')
    expect(b['User-Agent']).toContain('Chrome/147.0.0.0')
    expect(sanitizeRequestHeaders({}, V)['User-Agent']).toContain('Chrome/146.0.0.0')
  })
})
