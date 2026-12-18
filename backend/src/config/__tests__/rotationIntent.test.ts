import { describe, expect, it } from 'vitest';
import {
  ROTATION_INTENT_MAX_SKEW_MS,
  signRotationIntent,
  verifyRotationIntent,
} from '../credential-rotation.js';

const SECRET = 'test-intent-secret';
const NOW = 1_700_000_000_000;

function signed(overrides: Partial<{ label: string; performedBy: string; timestamp: number }> = {}) {
  const intent = { label: 'payments-key', performedBy: 'ops', timestamp: NOW, ...overrides };
  return { ...intent, signature: signRotationIntent(SECRET, intent) };
}

describe('verifyRotationIntent', () => {
  it('accepts an intent signed with the shared secret within the skew window', () => {
    expect(verifyRotationIntent(SECRET, signed(), NOW)).toBe(true);
  });

  it('rejects when no secret is configured, even with a well-formed signature', () => {
    expect(verifyRotationIntent(undefined, signed(), NOW)).toBe(false);
    expect(verifyRotationIntent('', signed(), NOW)).toBe(false);
  });

  it('rejects a signature made with a different secret', () => {
    const forged = { ...signed(), signature: signRotationIntent('other-secret', signed()) };
    expect(verifyRotationIntent(SECRET, forged, NOW)).toBe(false);
  });

  it('rejects an intent whose label or actor was changed after signing', () => {
    const intent = signed();
    expect(verifyRotationIntent(SECRET, { ...intent, label: 'other-key' }, NOW)).toBe(false);
    expect(verifyRotationIntent(SECRET, { ...intent, performedBy: 'mallory' }, NOW)).toBe(false);
  });

  it('rejects an intent outside the skew window in either direction', () => {
    const stale = signed({ timestamp: NOW - ROTATION_INTENT_MAX_SKEW_MS - 1 });
    const future = signed({ timestamp: NOW + ROTATION_INTENT_MAX_SKEW_MS + 1 });
    expect(verifyRotationIntent(SECRET, stale, NOW)).toBe(false);
    expect(verifyRotationIntent(SECRET, future, NOW)).toBe(false);
  });

  it('rejects malformed signatures without throwing', () => {
    const intent = signed();
    expect(verifyRotationIntent(SECRET, { ...intent, signature: 'not-hex' }, NOW)).toBe(false);
    expect(verifyRotationIntent(SECRET, { ...intent, signature: '' }, NOW)).toBe(false);
  });
});
