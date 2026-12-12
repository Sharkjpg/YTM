// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { libraryBridge } from '../src/plugins/library/inject'
import { LIBRARY_CSS } from '../src/plugins/library/css'
import { INITIAL_LIBRARY_VISIT, libraryFilterStep } from '../src/shared/library-filter'
import type { LibraryEvent, LibraryVisit } from '../src/shared/library-filter'

/** Runs a sequence of events through the reducer and reports which of them asked to apply the Playlists filter. */
function run(events: LibraryEvent[], enabled = true): { applies: boolean[]; state: LibraryVisit } {
  let state = INITIAL_LIBRARY_VISIT
  const applies: boolean[] = []
  for (const e of events) {
    const r = libraryFilterStep(state, e, enabled)
    state = r.state
    applies.push(r.apply)
  }
  return { applies, state }
}
const nav = (path: string): LibraryEvent => ({ type: 'navigate', path })

describe('Library auto-filter: the per-visit decision', () => {
  it('applies Playlists when the Library opens on its unfiltered landing page', () => {
    expect(run([nav('/library')]).applies).toEqual([true])
    expect(run([nav('/'), nav('/library')]).applies).toEqual([false, true])
  })

  it('applies at most once per visit (a second landing navigation in the same visit is left alone)', () => {
    expect(run([nav('/library'), nav('/library')]).applies).toEqual([true, false])
  })

  it('does nothing when the setting is off', () => {
    expect(run([nav('/library')], false).applies).toEqual([false])
  })

  it('does nothing outside the Library, and for chip pages', () => {
    expect(run([nav('/'), nav('/playlist'), nav('/explore')]).applies).toEqual([false, false, false])
    expect(run([nav('/library/songs'), nav('/library/albums')]).applies).toEqual([false, false])
  })

  it('does not fight a manual switch back to All (the landing page after a user choice)', () => {
    // open Library -> auto Playlists -> user clicks "All" -> landing again
    const r = run([nav('/library'), nav('/library/playlists'), { type: 'user-choice' }, nav('/library')])
    expect(r.applies).toEqual([true, false, false, false])
  })

  it('does not fight a manual switch to Songs / Albums / Artists / Podcasts and back', () => {
    const r = run([nav('/library'), nav('/library/playlists'), { type: 'user-choice' }, nav('/library/songs'), { type: 'user-choice' }, nav('/library'), nav('/library/albums')])
    expect(r.applies.some(Boolean)).toBe(true)
    expect(r.applies.slice(1)).toEqual([false, false, false, false, false, false])
  })

  it('does not apply when the user picks All from a chip page (the choice arrives before the landing page)', () => {
    expect(run([nav('/library/songs'), { type: 'user-choice' }, nav('/library')]).applies).toEqual([false, false, false])
  })

  it('treats leaving and coming back as a new visit', () => {
    const r = run([nav('/library'), nav('/library/playlists'), { type: 'user-choice' }, nav('/library'), nav('/'), nav('/library')])
    expect(r.applies).toEqual([true, false, false, false, false, true])
  })

  it('a trailing slash and upper case do not matter', () => {
    expect(run([nav('/Library/')]).applies).toEqual([true])
    expect(run([nav('/library/Songs/')]).applies).toEqual([false])
  })

  it('the sidebar Library button on a chip page opens the Library afresh; on the All view it keeps it', () => {
    // on Songs, click sidebar Library -> new visit -> Playlists
    const fresh = run([nav('/library/songs'), { type: 'reopen', path: '/library/songs' }, nav('/library')])
    expect(fresh.applies).toEqual([false, false, true])
    // user went to All on purpose, then clicks the sidebar Library button: stays on All
    const keep = run([nav('/library'), nav('/library/playlists'), { type: 'user-choice' }, nav('/library'), { type: 'reopen', path: '/library' }, nav('/library')])
    expect(keep.applies).toEqual([true, false, false, false, false, false])
  })

  it('is self-contained, so it can be shipped to the page as source text', () => {
    const copy = new Function(`return (${libraryFilterStep.toString()})`)() as typeof libraryFilterStep
    expect(copy(INITIAL_LIBRARY_VISIT, nav('/library'), true).apply).toBe(true)
  })
})

// ------------------------------------------------------------------ the in-page bridge against a fake YouTube Music page
const w = window as unknown as Record<string, any>
const LANDING = 'FEmusic_library_landing'

interface Fake {
  render(): void
  clicks: string[]
  go(path: string): void
  chip(label: string): HTMLElement
}

/** Builds the bits of the real page the bridge relies on (verified against music.youtube.com's markup). */
function buildPage(path: string, playlists = 3): Fake {
  document.body.innerHTML = ''
  const app = document.createElement('ytmusic-app')
  document.body.appendChild(app)

  const guide = document.createElement('div')
  guide.id = 'items'
  const entry = (browseId: string, title: string, collapsed = false): HTMLElement => {
    const e = document.createElement('ytmusic-guide-entry-renderer') as any
    e.data = { navigationEndpoint: { browseEndpoint: { browseId } } }
    if (collapsed) e.setAttribute('is-collapsed', '')
    e.innerHTML = `<tp-yt-paper-item><div class="title-column"><div class="title-group"><yt-formatted-string class="title">${title}</yt-formatted-string></div></div></tp-yt-paper-item>`
    return e
  }
  guide.append(entry('FEmusic_home', 'Home'), entry(LANDING, 'Library'), entry(LANDING, 'Library', true), entry('VLLM', 'Liked Music'))
  for (let i = 0; i < playlists; i++) guide.append(entry(`VLPL${i}`, `Playlist ${i}`))
  app.appendChild(guide)

  const browse = document.createElement('ytmusic-browse-response')
  browse.innerHTML = `<div id="header"><ytmusic-chip-cloud-renderer><iron-selector id="chips"></iron-selector></ytmusic-chip-cloud-renderer></div>`
  app.appendChild(browse)

  const fake: Fake = {
    render: () => render(),
    clicks: [],
    go(next: string) {
      history.pushState({}, '', next)
      render()
      document.dispatchEvent(new Event('yt-navigate-finish'))
    },
    chip(label: string) {
      return [...document.querySelectorAll('ytmusic-chip-cloud-chip-renderer')].find((c) => c.textContent?.trim() === label) as HTMLElement
    }
  }

  const SLUG: Record<string, string> = { Playlists: 'playlists', Songs: 'songs', Albums: 'albums', Artists: 'artists', Podcasts: 'podcasts' }
  const render = (): void => {
    const selector = browse.querySelector('#chips')!
    selector.textContent = ''
    if (!/^\/library/.test(location.pathname)) return
    for (const label of Object.keys(SLUG)) {
      const chip = document.createElement('ytmusic-chip-cloud-chip-renderer') as any
      const selected = location.pathname === `/library/${SLUG[label]}`
      chip.data = { navigationEndpoint: { browseEndpoint: { browseId: label === 'Playlists' ? 'FEmusic_liked_playlists' : `FEmusic_${SLUG[label]}` } } }
      if (selected) chip.setAttribute('is-selected', '')
      chip.innerHTML = `<div><a aria-selected="${selected}" role="tab"><yt-formatted-string class="text">${label}</yt-formatted-string></a></div>`
      // what YouTube Music's own chip does: clicking an unselected one navigates; clicking the selected one clears it
      chip.querySelector('a').addEventListener('click', (event: MouseEvent) => {
        event.preventDefault()
        fake.clicks.push(label)
        fake.go(selected ? '/library' : `/library/${SLUG[label]}`)
      })
      selector.appendChild(chip)
    }
  }
  // the page's navigate event (what the bridge dispatches for "All", and what the command palette uses too)
  app.addEventListener('yt-navigate', (e) => {
    const id = (e as CustomEvent).detail?.endpoint?.browseEndpoint?.browseId
    fake.clicks.push(`navigate:${id}`)
    fake.go(id === LANDING ? '/library' : '/library/playlists')
  })

  history.pushState({}, '', path)
  render()
  return fake
}

const inject = (): void => void new Function(`(${libraryBridge.toString()})(${libraryFilterStep.toString()})`)()
const settle = async (ms = 400): Promise<void> => void (await vi.advanceTimersByTimeAsync(ms))
/** A real user click: bubbles through the document like a mouse click does. */
const userClick = (el: Element): void => void el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  try {
    w['__ytmdLibrary']?.destroy?.()
  } catch {
    /* already gone */
  }
  delete w['__ytmdLibrary']
  document.body.innerHTML = ''
  document.documentElement.removeAttribute('data-ytmd-lib-ui')
  vi.useRealTimers()
})

describe('Library bridge: default filter', () => {
  it('opens the Library on Playlists by clicking the native chip', async () => {
    const page = buildPage('/library')
    inject()
    await settle()
    expect(page.clicks).toEqual(['Playlists'])
    expect(location.pathname).toBe('/library/playlists')
  })

  it('waits for chips that load late, then applies', async () => {
    const page = buildPage('/library')
    document.querySelector('#chips')!.textContent = '' // not rendered yet
    inject()
    await settle()
    expect(page.clicks).toEqual([])
    page.render() // the chips arrive (no navigation: the page just fills them in)
    await settle()
    expect(page.clicks).toEqual(['Playlists'])
    expect(location.pathname).toBe('/library/playlists')
  })

  it('leaves a manual switch to All alone for the rest of the visit (no re-applying, no fighting)', async () => {
    const page = buildPage('/library')
    inject()
    await settle()
    expect(location.pathname).toBe('/library/playlists')

    userClick(document.querySelectorAll('.ytmd-seg')[0]) // the explicit "All" segment
    await settle(2500)
    expect(location.pathname).toBe('/library')
    expect(page.clicks).toEqual(['Playlists', `navigate:${LANDING}`])

    await settle(10_000)
    expect(location.pathname).toBe('/library') // still All
    expect(page.clicks.filter((c) => c === 'Playlists')).toHaveLength(1)
  })

  it('leaves a manual switch to Songs (and back to All via the chip) alone', async () => {
    const page = buildPage('/library')
    inject()
    await settle()
    userClick(page.chip('Songs').querySelector('a')!)
    await settle(2500)
    expect(location.pathname).toBe('/library/songs')
    userClick(page.chip('Songs').querySelector('a')!) // the selected chip, clicked again = back to All on YouTube Music
    await settle(2500)
    expect(location.pathname).toBe('/library')
    expect(page.clicks.filter((c) => c === 'Playlists')).toHaveLength(1)
  })

  it('applies again on the next visit after leaving the Library', async () => {
    const page = buildPage('/library')
    inject()
    await settle()
    page.go('/')
    await settle()
    page.go('/library')
    await settle()
    expect(page.clicks.filter((c) => c === 'Playlists')).toHaveLength(2)
  })

  it('is off when the setting is off', async () => {
    const page = buildPage('/library')
    inject()
    w['__ytmdLibrary'].setConfig({ defaultToPlaylists: false })
    page.go('/') // reset, then open again with the setting off
    page.go('/library')
    await settle(2500)
    expect(page.clicks.filter((c) => c === 'Playlists')).toHaveLength(1) // only the first (before it was switched off)
    expect(location.pathname).toBe('/library')
  })

  it('does not touch a filtered page that is already showing', async () => {
    const page = buildPage('/library/songs')
    inject()
    await settle(2500)
    expect(page.clicks).toEqual([])
    expect(location.pathname).toBe('/library/songs')
  })

  it('falls back to navigating itself when the chip click did not switch the page', async () => {
    const page = buildPage('/library')
    page.chip('Playlists').querySelector('a')!.addEventListener('click', (e) => { e.preventDefault(); e.stopImmediatePropagation() }, true)
    inject()
    await settle(2500)
    expect(page.clicks).toContain('navigate:FEmusic_liked_playlists')
    expect(location.pathname).toBe('/library/playlists')
  })
})

describe('Library bridge: revamped UI', () => {
  it('shows a playlist count on the sidebar Library button (and never counts Liked Music)', async () => {
    buildPage('/', 4)
    inject()
    await settle()
    const badges = document.querySelectorAll('.ytmd-lib-count')
    expect(badges.length).toBe(2) // the expanded and the collapsed entry both exist; CSS hides the collapsed one
    expect(badges[0].textContent).toBe('4')
    expect(document.querySelector('ytmusic-guide-entry-renderer[data-ytmd-lib]')).not.toBeNull()
  })

  it('builds a segmented bar with an explicit All, the native chips, the count and a Recap button', async () => {
    buildPage('/library/songs', 5)
    inject()
    w['__ytmdLibrary'].setConfig({ recap: true })
    await settle()
    const labels = [...document.querySelectorAll('.ytmd-seg')].map((b) => b.textContent)
    expect(labels).toEqual(['All', 'Playlists', 'Songs', 'Albums', 'Artists', 'Podcasts'])
    expect(document.querySelector('.ytmd-seg.on')?.textContent).toBe('Songs')
    expect(document.querySelector('.ytmd-lib-sub')?.textContent).toBe('5 playlists')
    expect(document.querySelector('.ytmd-lib-recap')).not.toBeNull()
    expect(document.querySelector('[data-ytmd-seg]')).not.toBeNull()
  })

  it('marks All as the active segment on the unfiltered view, and a segment click switches in one click', async () => {
    const page = buildPage('/library/songs')
    inject()
    await settle()
    const seg = (name: string): HTMLElement => [...document.querySelectorAll<HTMLElement>('.ytmd-seg')].find((b) => b.textContent === name)!
    userClick(seg('Albums'))
    await settle(2500)
    expect(location.pathname).toBe('/library/albums')
    expect(document.querySelector('.ytmd-seg.on')?.textContent).toBe('Albums')
    userClick(seg('All'))
    await settle(2500)
    expect(location.pathname).toBe('/library')
    expect(document.querySelector('.ytmd-seg.on')?.textContent).toBe('All')
    expect(page.clicks).toContain(`navigate:${LANDING}`)
  })

  it('the Recap button asks the app (by name) to open the Recap', async () => {
    buildPage('/library/songs')
    inject()
    w['__ytmdLibrary'].setConfig({ recap: true })
    await settle()
    const seen: string[] = []
    window.addEventListener('__ytmd:action', (e) => seen.push((e as CustomEvent).detail))
    userClick(document.querySelector('.ytmd-lib-recap')!)
    expect(seen).toEqual(['recap'])
  })

  it('has no Recap button unless asked for', async () => {
    buildPage('/library/songs')
    inject()
    await settle()
    expect(document.querySelector('.ytmd-lib-recap')).toBeNull()
  })

  it('leaves the native look alone when the revamp is off, and cleans up on destroy', async () => {
    buildPage('/library/songs')
    inject()
    await settle()
    w['__ytmdLibrary'].setConfig({ revamp: false })
    expect(document.querySelector('#ytmd-lib-bar')).toBeNull()
    expect(document.querySelector('.ytmd-lib-count')).toBeNull()
    expect(document.documentElement.hasAttribute('data-ytmd-lib-ui')).toBe(false)
    w['__ytmdLibrary'].setConfig({ revamp: true })
    await settle()
    expect(document.querySelector('#ytmd-lib-bar')).not.toBeNull()
    w['__ytmdLibrary'].destroy()
    expect(document.querySelector('#ytmd-lib-bar')).toBeNull()
    expect(document.querySelector('[data-ytmd-seg]')).toBeNull()
    expect(w['__ytmdLibrary']).toBeUndefined()
  })

  it('removes the bar when leaving the Library', async () => {
    const page = buildPage('/library/songs')
    inject()
    await settle()
    expect(document.querySelector('#ytmd-lib-bar')).not.toBeNull()
    page.go('/')
    await settle()
    expect(document.querySelector('#ytmd-lib-bar')).toBeNull()
  })

  it('only restyles through the revamp switch (the stylesheet is gated on it)', () => {
    const rules = LIBRARY_CSS.split('}').map((r) => r.trim()).filter((r) => r.includes('{') && !r.startsWith('/*'))
    const ytOwn = rules.filter((r) => /ytmusic-|iron-selector/.test(r.split('{')[0]))
    for (const r of ytOwn) expect(r.split('{')[0]).toMatch(/data-ytmd-lib|\.ytmd-|\[data-ytmd/)
  })
})

describe('Library bridge: idle cost', () => {
  it('leaves no timer, observer-driven loop or interval behind once the page has settled', async () => {
    buildPage('/library')
    const interval = vi.spyOn(window, 'setInterval')
    inject()
    await settle(30_000)
    expect(interval).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('stops watching the page after the bounded window (a quiet DOM costs nothing)', async () => {
    buildPage('/library')
    inject()
    await settle(30_000)
    const before = document.querySelectorAll('.ytmd-seg').length
    document.body.appendChild(document.createElement('div')) // a mutation long after the watch window
    await settle(1_000)
    expect(vi.getTimerCount()).toBe(0)
    expect(document.querySelectorAll('.ytmd-seg').length).toBe(before)
  })
})
