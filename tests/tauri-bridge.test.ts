// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { afterEach, expect, test, vi } from 'vitest'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(() => Promise.resolve(null)) }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(() => Promise.resolve(() => undefined)) }))

afterEach(() => {
  const w = window as unknown as Record<string, unknown>
  delete w.__TAURI_INTERNALS__
  delete w.ytmd
})

test('the Rust build reports the version from package.json', async () => {
  const { version } = JSON.parse(readFileSync('package.json', 'utf8')) as { version: string }
  const w = window as unknown as { __TAURI_INTERNALS__?: unknown; ytmd?: { version: string } }
  w.__TAURI_INTERNALS__ = {}
  const { installTauriBridge } = await import('../src/renderer/tauri-bridge')
  installTauriBridge()
  expect(w.ytmd?.version).toBe(version)
  expect(readFileSync('src/renderer/tauri-bridge.ts', 'utf8')).not.toMatch(/version: '\d/)
})
