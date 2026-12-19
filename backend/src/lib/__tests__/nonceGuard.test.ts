import { describe, expect, it } from 'vitest';
import { NonceGuard } from '../nonceGuard.js';

function clock(start = 0) {
  let t = start;
  return { now: () => t, advance: (ms: number) => { t += ms; } };
}

describe('NonceGuard', () => {
  it('accepts a nonce once and refuses its replay', () => {
    const guard = new NonceGuard({ ttlMs: 60_000, now: clock().now });
    expect(guard.consume('credit', 'n-1')).toBe(true);
    expect(guard.consume('credit', 'n-1')).toBe(false);
  });

  it('scopes nonces so the same value in another scope is independent', () => {
    const guard = new NonceGuard({ ttlMs: 60_000, now: clock().now });
    expect(guard.consume('credit', 'n-1')).toBe(true);
    expect(guard.consume('refund', 'n-1')).toBe(true);
  });

  it('forgets a nonce only after its TTL has elapsed', () => {
    const t = clock();
    const guard = new NonceGuard({ ttlMs: 1_000, now: t.now });
    guard.consume('credit', 'n-1');
    t.advance(999);
    expect(guard.consume('credit', 'n-1')).toBe(false);
    t.advance(1);
    expect(guard.consume('credit', 'n-1')).toBe(true);
  });

  it('drops expired entries so memory does not grow without bound', () => {
    const t = clock();
    const guard = new NonceGuard({ ttlMs: 1_000, now: t.now });
    guard.consume('credit', 'a');
    guard.consume('credit', 'b');
    t.advance(1_000);
    guard.consume('credit', 'c');
    expect(guard.size).toBe(1);
  });

  it('refuses new nonces at capacity instead of evicting remembered ones', () => {
    const guard = new NonceGuard({ ttlMs: 60_000, maxEntries: 2, now: clock().now });
    expect(guard.consume('credit', 'a')).toBe(true);
    expect(guard.consume('credit', 'b')).toBe(true);
    expect(guard.consume('credit', 'c')).toBe(false);
    expect(guard.consume('credit', 'a')).toBe(false);
  });
});
