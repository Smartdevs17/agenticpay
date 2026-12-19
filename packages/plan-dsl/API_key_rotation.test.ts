import { describe, expect, it } from 'vitest';
import {
  ApiKeyRotationPlanError,
  findApiKeyRotationRule,
  parseApiKeyRotationPlan,
} from './API_key_rotation';

describe('API key rotation plan DSL', () => {
  it('parses rotation schedules, grace windows and scopes', () => {
    const plan = parseApiKeyRotationPlan(`
      # live key rotates every quarter
      key sk_live_primary every=90d grace=7d max_active=2 scopes=payments:write,webhooks:write
      key sk_live_readonly every=180d grace=1d max_active=1 scopes=payments:read,payments:read
    `);

    expect(plan.rules).toEqual([
      {
        keyId: 'sk_live_primary',
        everyDays: 90,
        graceDays: 7,
        maxActiveKeys: 2,
        allowedScopes: ['payments:write', 'webhooks:write'],
      },
      {
        keyId: 'sk_live_readonly',
        everyDays: 180,
        graceDays: 1,
        maxActiveKeys: 1,
        allowedScopes: ['payments:read'],
      },
    ]);
    expect(findApiKeyRotationRule(plan, 'sk_live_primary')?.graceDays).toBe(7);
    expect(findApiKeyRotationRule(plan, 'missing')).toBeUndefined();
  });

  it('rejects malformed rules with the source line', () => {
    expect(() => parseApiKeyRotationPlan('')).toThrow(/no keys/);
    expect(() => parseApiKeyRotationPlan('rotate sk_live every=90d')).toThrow(/expected `key/);
    expect(() => parseApiKeyRotationPlan('key SK_LIVE every=90d grace=7d max_active=2 scopes=read')).toThrow(/lowercase/);
    expect(() => parseApiKeyRotationPlan('key sk_live every=0d grace=7d max_active=2 scopes=read')).toThrow(/1d and 3650d/);
    expect(() => parseApiKeyRotationPlan('key sk_live every=90 grace=7d max_active=2 scopes=read')).toThrow(/duration in days/);
    expect(() => parseApiKeyRotationPlan('key sk_live every=90d grace=7d max_active=2 scopes=admin:all')).toThrow(/invalid scope/);
    expect(() => parseApiKeyRotationPlan('key sk_live every=90d grace=7d max_active=9 scopes=read')).toThrow(/max_active/);
    expect(() => parseApiKeyRotationPlan('key sk_live every=90d grace=7d max_active=2 scopes=read color=red')).toThrow(/unknown key/);
    expect(() => parseApiKeyRotationPlan('key sk_live every=90d grace=7d max_active=2')).toThrow(/scopes is required/);
  });

  it('rejects duplicate keys and oversized plans', () => {
    expect(() => parseApiKeyRotationPlan(
      'key sk_live every=90d grace=7d max_active=2 scopes=read\nkey sk_live every=30d grace=1d max_active=1 scopes=read',
    )).toThrow(/defined twice/);
    expect(() => parseApiKeyRotationPlan(`${'#'.repeat(9000)}\nkey sk_live every=90d grace=7d max_active=2 scopes=read`)).toThrow(ApiKeyRotationPlanError);
  });
});
