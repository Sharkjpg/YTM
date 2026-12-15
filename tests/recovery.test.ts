import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { CrashBudget, RetryBackoff } from '../src/main/windows/recovery'

describe('offline retry backoff', () => {
  it('backs off from 5 s to a 60 s cap, and starts over after a success', () => {
    const b = new RetryBackoff()
    expect([b.next(), b.next(), b.next(), b.next(), b.next(), b.next()]).toEqual([5000, 10_000, 20_000, 40_000, 60_000, 60_000])
    b.reset()
    expect(b.next()).toBe(5000)
  })
})

describe('music view crash recovery', () => {
  it('reloads with a growing delay, gives up after a crash loop, and forgives a page that stayed up a minute', () => {
    let now = 0
    const c = new CrashBudget(() => now)
    const delays: (number | null)[] = []
    for (let i = 0; i < 6; i++) {
      delays.push(c.onCrash())
      now += 5000
    }
    expect(delays).toEqual([1000, 2000, 4000, 8000, 16_000, null])
    now += 61_000
    expect(c.onCrash()).toBe(1000)
  })

  it('is wired to the music view, ignores a clean exit, and the offline page backs off', () => {
    const wm = readFileSync(join(__dirname, '../src/main/windows/window-manager.ts'), 'utf8')
    expect(wm).toMatch(/wc\.on\('render-process-gone'[\s\S]*?details\.reason === 'clean-exit'/)
    expect(wm).toMatch(/this\.retryBackoff\.next\(\)/)
    expect(wm).not.toMatch(/void this\.loadYtm\(url\), 5000\)/)
  })

  it('a closed window takes its bounds saver with it (the mini-player is recreated)', () => {
    const wm = readFileSync(join(__dirname, '../src/main/windows/window-manager.ts'), 'utf8')
    expect(wm).toMatch(/win\.once\('closed', \(\) => \{\s*this\.stateSavers = this\.stateSavers\.filter/)
  })
})
