/**
 * API key rotation plan DSL (#1769).
 *
 * Operators declare which keys rotate automatically, how long the old key
 * keeps working during the overlap window, and which scopes a replacement may
 * carry. The parser is strict and bounded; unknown keys, invalid durations or
 * unscoped names fail with the source line.
 *
 *   # rotate the live key every 90 days, keep the old key 7 days
 *   key sk_live_primary every=90d grace=7d max_active=2 scopes=payments:write,webhooks:write
 *   key sk_live_readonly every=180d grace=1d max_active=1 scopes=payments:read
 */

export const MAX_API_KEY_PLAN_BYTES = 8 * 1024;
export const MAX_KEY_ROTATION_RULES = 32;
export const MAX_SCOPES_PER_KEY = 32;

const KEY_ID = /^[a-z0-9][a-z0-9_-]{1,63}$/;
const DURATION = /^([0-9]{1,5})d$/;
const SCOPE = /^(?:\*|read|write|[a-z][a-z0-9_]*:(?:read|write|\*))$/;
const RULE_KEYS = new Set(['every', 'grace', 'max_active', 'scopes']);

export type ApiKeyRotationPlanErrorCode = 'PLAN_TOO_LARGE' | 'PLAN_SYNTAX' | 'DUPLICATE_KEY';

export class ApiKeyRotationPlanError extends Error {
  readonly code: ApiKeyRotationPlanErrorCode;
  /** 1-based source line. */
  readonly line?: number;

  constructor(code: ApiKeyRotationPlanErrorCode, message: string, line?: number) {
    super(line === undefined ? message : `line ${line}: ${message}`);
    this.name = 'ApiKeyRotationPlanError';
    this.code = code;
  }
}

export interface ApiKeyRotationRule {
  keyId: string;
  /** Days between rotations. */
  everyDays: number;
  /** Days the previous key stays valid after rotation. */
  graceDays: number;
  /** Maximum active or rotating keys allowed for this key id. */
  maxActiveKeys: number;
  allowedScopes: readonly string[];
}

export interface ApiKeyRotationPlan {
  rules: readonly ApiKeyRotationRule[];
}

function syntax(line: number, message: string): never {
  throw new ApiKeyRotationPlanError('PLAN_SYNTAX', message, line);
}

function parseDays(value: string, line: number, key: string): number {
  const match = DURATION.exec(value);
  if (!match) syntax(line, `${key} must be a duration in days, for example 90d`);
  const days = Number(match[1]);
  if (!Number.isSafeInteger(days) || days < 1 || days > 3650) syntax(line, `${key} must be between 1d and 3650d`);
  return days;
}

export function parseApiKeyRotationPlan(source: string): ApiKeyRotationPlan {
  if (typeof source !== 'string') throw new ApiKeyRotationPlanError('PLAN_SYNTAX', 'plan must be a string');
  if (new TextEncoder().encode(source).byteLength > MAX_API_KEY_PLAN_BYTES) {
    throw new ApiKeyRotationPlanError('PLAN_TOO_LARGE', `plan exceeds ${MAX_API_KEY_PLAN_BYTES} bytes`);
  }

  const seen = new Set<string>();
  const rules: ApiKeyRotationRule[] = [];

  source.split(/\r?\n/).forEach((raw, index) => {
    const line = index + 1;
    const text = raw.replace(/#.*$/, '').trim();
    if (text.length === 0) return;
    if (rules.length >= MAX_KEY_ROTATION_RULES) syntax(line, `plan exceeds ${MAX_KEY_ROTATION_RULES} keys`);

    const tokens = text.split(/\s+/);
    if (tokens[0] !== 'key' || tokens.length < 3) syntax(line, 'expected `key <id> every=<n>d grace=<n>d max_active=<n> scopes=<scope>,...`');
    const keyId = tokens[1];
    if (!KEY_ID.test(keyId)) syntax(line, 'key id must be 2-64 lowercase letters, digits, `_` or `-`');
    if (seen.has(keyId)) throw new ApiKeyRotationPlanError('DUPLICATE_KEY', `key ${keyId} is defined twice`, line);
    seen.add(keyId);

    const values = new Map<string, string>();
    for (const token of tokens.slice(2)) {
      const separator = token.indexOf('=');
      if (separator <= 0 || separator === token.length - 1) syntax(line, `expected key=value, got ${token.slice(0, 32)}`);
      const key = token.slice(0, separator);
      const value = token.slice(separator + 1);
      if (!RULE_KEYS.has(key)) syntax(line, `unknown key ${key.slice(0, 32)}`);
      if (values.has(key)) syntax(line, `duplicate key ${key}`);
      values.set(key, value);
    }
    if (!values.has('every')) syntax(line, 'every is required');
    if (!values.has('grace')) syntax(line, 'grace is required');
    if (!values.has('max_active')) syntax(line, 'max_active is required');
    if (!values.has('scopes')) syntax(line, 'scopes is required');

    const maxActiveKeys = Number(values.get('max_active'));
    if (!Number.isInteger(maxActiveKeys) || maxActiveKeys < 1 || maxActiveKeys > 5) syntax(line, 'max_active must be an integer from 1 to 5');

    const scopes = values.get('scopes')!.split(',');
    if (scopes.length === 0 || scopes.length > MAX_SCOPES_PER_KEY) syntax(line, `scopes must contain 1-${MAX_SCOPES_PER_KEY} entries`);
    const uniqueScopes: string[] = [];
    for (const scope of scopes) {
      if (!SCOPE.test(scope)) syntax(line, `invalid scope ${scope.slice(0, 32)}`);
      if (!uniqueScopes.includes(scope)) uniqueScopes.push(scope);
    }

    rules.push({
      keyId,
      everyDays: parseDays(values.get('every')!, line, 'every'),
      graceDays: parseDays(values.get('grace')!, line, 'grace'),
      maxActiveKeys,
      allowedScopes: uniqueScopes,
    });
  });

  if (rules.length === 0) throw new ApiKeyRotationPlanError('PLAN_SYNTAX', 'plan contains no keys');
  return { rules };
}

export function findApiKeyRotationRule(plan: ApiKeyRotationPlan, keyId: string): ApiKeyRotationRule | undefined {
  return plan.rules.find((rule) => rule.keyId === keyId);
}
