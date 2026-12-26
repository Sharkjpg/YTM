// @vitest-environment jsdom
/** Rendering tests for the running sleep timer's text in both places that show it: the player-bar popover and the Settings badge. */
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import type { Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Popover } from '../src/renderer/components/Popover'
import { SettingsModal } from '../src/renderer/components/SettingsModal'
import type { PluginInfo } from '../src/shared/types'

/** The mounted React root and its container, replaced for every test. */
let root: Root
let host: HTMLElement
/** The plugin status the fake bridge reports; set by `show`. */
let status: PluginInfo['status'] = {}

/** Subscriptions in the preload bridge return an unsubscribe function. */
const subscribe = () => () => undefined
/** The sleep timer as main reports it, without setting fields so only the status text varies. */
const timer = (): PluginInfo => ({ id: 'sleep-timer', name: 'Sleep Timer', description: '', enabled: true, settings: {}, fields: [], status })

// Fresh page and fake bridge per test, so no rendered text carries over.
beforeEach(() => {
  ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  // Only the bridge calls the two windows make on mount; both are sent straight to the sleep timer's view.
  ;(window as unknown as Record<string, unknown>)['ytmd'] = {
    plugins: { list: async () => [timer()], onChanged: subscribe },
    popover: { getKind: async () => 'sleep', onShow: subscribe },
    updates: { getStatus: async () => ({ state: 'idle' }), onStatus: subscribe },
    window: { takeSettingsTab: async () => 'playback', onShowTab: subscribe }
  }
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
// Unmounting also removes the windows' key listeners.
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

/** Renders a whole window with this timer status; the async act also flushes the bridge promises. */
async function show(component: () => React.JSX.Element, next: PluginInfo['status']): Promise<void> {
  status = { active: true, ...next }
  await act(async () => root.render(createElement(component)))
}

/** Exact texts per status. The first two rows have mode equal to remaining, so the count may appear only once. */
const CASES = [
  { name: 'identical labels', status: { mode: '3 songs', remaining: '3 songs', fading: false }, line: 'until playback stops', badge: '⏾ 3 songs left' },
  { name: 'identical labels while fading', status: { mode: '3 songs', remaining: '3 songs', fading: true }, line: 'Fading out…', badge: '⏾ 3 songs left · fading' },
  { name: 'distinct labels', status: { mode: '30 min', remaining: '12:34', fading: false }, line: 'until playback stops · 30 min', badge: '⏾ 30 min · 12:34 left' },
  { name: 'distinct labels while fading', status: { mode: '1 song', remaining: '0:07', fading: true }, line: 'Fading out… · 1 song', badge: '⏾ 1 song · 0:07 left · fading' }
]

// Every status is checked in both windows, so their wording cannot drift apart unnoticed.
describe('running sleep timer text', () => {
  // The popover shows the remaining value large, with the fade state and mode on the line below.
  it.each(CASES)('popover: $name', async (c) => {
    await show(Popover, c.status)
    const figure = host.querySelector('.tabular-nums')! // the big figure; the line under it is its next sibling
    expect(figure.textContent).toBe(c.status.remaining)
    expect(figure.nextElementSibling!.textContent).toBe(c.line)
  })

  // The badge puts mode, remaining value and fade state on one line.
  it.each(CASES)('settings badge: $name', async (c) => {
    await show(SettingsModal, c.status)
    // The badge sits right after the plugin name in the card header.
    const title = [...host.querySelectorAll('h3')].find((h) => h.textContent === 'Sleep Timer')!
    expect(title.nextElementSibling!.textContent).toBe(c.badge)
  })
})
