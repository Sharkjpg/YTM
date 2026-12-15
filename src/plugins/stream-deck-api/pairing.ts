import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto'

/**
 * One-click pairing between YTM Desktop and a local client (the Stream Deck plugin).
 *
 * The client asks to pair; the user must approve in a native dialog inside YTM Desktop (or have pressed
 * "Connect Stream Deck" in Settings a moment earlier); only then does the client receive the API token,
 * exactly once, and only if it holds the secret poll key it was given when it asked. The token never appears
 * in a URL, a command line or a log line, so there is nothing for a deep link or process list to leak.
 *
 * Pure logic (clock, randomness and the confirmation prompt are injected) so it can be unit-tested.
 */

export interface PairingDeps {
  now(): number
  /** Shows the confirmation prompt to the user. Resolves true only for an explicit "Allow". */
  confirm(info: { client: string; code: string }): Promise<boolean>
  /** The current API token, or null when the API does not require one. */
  token(): string | null
  /** Called when a pairing request becomes pending, so the owner can watch the status only while it matters. */
  onPending?(): void
}

export type PairRequestResult =
  | { ok: true; tokenRequired: false }
  | { ok: true; tokenRequired: true; id: string; pollKey: string; code: string; expiresIn: number; autoApproved: boolean }
  | { ok: false; status: 409 | 429; message: string }

export type PairStatus =
  | { state: 'pending' }
  | { state: 'approved'; token: string }
  | { state: 'denied' }
  | { state: 'expired' }

export const PENDING_TTL_MS = 60_000
/** How long an answered request (an approved one holds the token) waits to be collected by its poller. */
export const ANSWERED_TTL_MS = 60_000
export const ARM_TTL_MS = 120_000
const WINDOW_MS = 60_000
const MAX_REQUESTS_PER_WINDOW = 6
const COOLDOWN_AFTER_DENY_MS = 5_000
const LOCKOUT_AFTER_DENIALS = 3
const LOCKOUT_MS = 60_000

interface Pending {
  id: string
  keyHash: Buffer
  state: 'pending' | 'approved' | 'denied'
  token?: string
  expiresAt: number
}

/** Display name only: letters, digits and a few separators, so it can never carry markup or control characters. */
export function cleanClientName(raw: unknown): string {
  const text = typeof raw === 'string' ? raw.replace(/[^A-Za-z0-9 ._()-]/g, '').replace(/\s+/g, ' ').trim().slice(0, 40) : ''
  return text || 'A local app'
}

const sha = (value: string): Buffer => createHash('sha256').update(value).digest()

export class PairingManager {
  private pending: Pending | null = null
  private armedUntil = 0
  private recent: number[] = []
  private denials = 0
  private blockedUntil = 0

  constructor(private readonly deps: PairingDeps) {}

  /** The user pressed "Connect Stream Deck" in Settings: the next request within the window needs no second prompt. */
  arm(ttlMs = ARM_TTL_MS): number {
    this.armedUntil = this.deps.now() + ttlMs
    return this.armedUntil
  }

  disarm(): void {
    this.armedUntil = 0
  }

  armedUntilMs(): number {
    return this.deps.now() < this.armedUntil ? this.armedUntil : 0
  }

  isArmed(): boolean {
    return this.armedUntilMs() > 0
  }

  /** True while a confirmation prompt is waiting for the user. */
  isPending(): boolean {
    this.expire()
    return this.pending?.state === 'pending'
  }

  /** Drops a request whose time is up: unanswered, or answered but never collected (it would hold the token forever). */
  private expire(): void {
    if (this.pending && this.deps.now() >= this.pending.expiresAt) this.pending = null
  }

  request(client: unknown): PairRequestResult {
    const token = this.deps.token()
    if (!token) return { ok: true, tokenRequired: false }

    const now = this.deps.now()
    this.expire()
    if (now < this.blockedUntil) return { ok: false, status: 429, message: 'Too many declined requests. Try again in a minute.' }
    this.recent = this.recent.filter((t) => now - t < WINDOW_MS)
    if (this.recent.length >= MAX_REQUESTS_PER_WINDOW) return { ok: false, status: 429, message: 'Too many pairing requests. Try again in a minute.' }
    if (this.pending?.state === 'pending') return { ok: false, status: 409, message: 'A pairing request is already waiting for confirmation in YTM Desktop.' }
    this.recent.push(now)

    const name = cleanClientName(client)
    const code = String(randomInt(1000, 10000))
    const pollKey = randomBytes(24).toString('hex')
    const entry: Pending = { id: randomBytes(12).toString('hex'), keyHash: sha(pollKey), state: 'pending', expiresAt: now + PENDING_TTL_MS }
    this.pending = entry
    this.deps.onPending?.()

    const autoApproved = this.isArmed()
    if (autoApproved) {
      this.disarm()
      this.settle(entry, true)
    } else {
      void this.deps
        .confirm({ client: name, code })
        .then((allowed) => this.settle(entry, allowed))
        .catch(() => this.settle(entry, false))
    }
    return { ok: true, tokenRequired: true, id: entry.id, pollKey, code, expiresIn: Math.round(PENDING_TTL_MS / 1000), autoApproved }
  }

  private settle(entry: Pending, allowed: boolean): void {
    if (this.pending !== entry || entry.state !== 'pending') return
    if (this.deps.now() >= entry.expiresAt) {
      this.pending = null // the answer came too late
      return
    }
    // The poller gets its own window to collect the answer; after that the entry (and the token in it) is dropped.
    entry.expiresAt = this.deps.now() + ANSWERED_TTL_MS
    const drop = setTimeout(() => this.expire(), ANSWERED_TTL_MS + 50)
    drop.unref?.()
    if (allowed) {
      entry.state = 'approved'
      entry.token = this.deps.token() ?? undefined
      this.denials = 0
    } else {
      entry.state = 'denied'
      this.denials++
      this.blockedUntil = this.deps.now() + (this.denials >= LOCKOUT_AFTER_DENIALS ? LOCKOUT_MS : COOLDOWN_AFTER_DENY_MS)
    }
  }

  /** Poll for the outcome. Only the holder of the poll key can read it; the token is handed out once. */
  status(id: unknown, pollKey: unknown): PairStatus | null {
    this.expire()
    const entry = this.pending
    if (!entry || typeof id !== 'string' || typeof pollKey !== 'string' || id !== entry.id) return null
    const given = sha(pollKey)
    if (given.length !== entry.keyHash.length || !timingSafeEqual(given, entry.keyHash)) return null
    if (entry.state === 'pending') return { state: 'pending' }
    this.pending = null
    if (entry.state === 'denied') return { state: 'denied' }
    return entry.token ? { state: 'approved', token: entry.token } : { state: 'expired' }
  }

  /** Forget everything in flight (token regenerated, plugin stopped). */
  reset(): void {
    this.pending = null
    this.disarm()
  }
}
