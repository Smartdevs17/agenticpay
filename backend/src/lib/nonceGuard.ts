export interface NonceGuardOptions {
  /** How long a consumed nonce is remembered. A replay after this window is accepted, so the window must outlive any signed request's validity. */
  ttlMs: number;
  /** Upper bound on remembered nonces. At capacity the guard refuses new nonces rather than evicting, so a replay cannot slip through. */
  maxEntries?: number;
  now?: () => number;
}

const DEFAULT_MAX_ENTRIES = 100_000;

export class NonceGuard {
  private readonly seen = new Map<string, number>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;

  constructor(options: NonceGuardOptions) {
    this.ttlMs = options.ttlMs;
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.now = options.now ?? Date.now;
  }

  /** Returns true the first time a nonce is presented in its scope, false on any replay or when the guard is full. */
  consume(scope: string, nonce: string): boolean {
    const now = this.now();
    this.prune(now);
    const key = `${scope}\u0000${nonce}`;
    if (this.seen.has(key)) return false;
    if (this.seen.size >= this.maxEntries) return false;
    this.seen.set(key, now + this.ttlMs);
    return true;
  }

  get size(): number {
    return this.seen.size;
  }

  private prune(now: number): void {
    for (const [key, expiresAt] of this.seen) {
      if (expiresAt > now) break;
      this.seen.delete(key);
    }
  }
}
