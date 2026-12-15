/**
 * Timing for the music view's two recovery paths, kept free of Electron so it can be tested.
 *
 *  - Offline: a failed load is retried after 5 s, 10 s, 20 s, 40 s, then once a minute, instead of every 5 s forever.
 *  - Renderer crash: the page is reloaded after 1 s, 2 s, 4 s, ... (at most 30 s), and after `maxRestarts` crashes in a
 *    row it is left alone (an endless crash loop would burn CPU). A page that stayed up for `stableMs` starts over.
 */
export class RetryBackoff {
  private attempt = 0

  constructor(
    private readonly baseMs = 5000,
    private readonly maxMs = 60_000
  ) {}

  /** The delay before the next retry; each call doubles it, up to the cap. */
  next(): number {
    const delay = Math.min(this.maxMs, this.baseMs * 2 ** this.attempt)
    if (delay < this.maxMs) this.attempt++
    return delay
  }

  reset(): void {
    this.attempt = 0
  }
}

export class CrashBudget {
  private count = 0
  private last = Number.NEGATIVE_INFINITY

  constructor(
    private readonly now: () => number = Date.now,
    private readonly maxRestarts = 5,
    private readonly stableMs = 60_000
  ) {}

  /** The delay before reloading the crashed page, or null when it crashed too often to try again. */
  onCrash(): number | null {
    const t = this.now()
    if (t - this.last > this.stableMs) this.count = 0
    this.last = t
    if (this.count >= this.maxRestarts) return null
    return Math.min(30_000, 1000 * 2 ** this.count++)
  }
}
