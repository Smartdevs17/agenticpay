/**
 * In-app alert policy DSL (#1789).
 *
 * Declares how each alert type is guarded; `backend/src/lib/in_app_alert.ts`
 * turns a parsed plan into composed guard functions.
 *
 *   # one line per alert type; `default` covers the rest
 *   alert default dedupe=10m max=20/60m quiet=on mute=on
 *   alert security.login dedupe=1m quiet=off mute=off
 */

export const MAX_ALERT_PLAN_BYTES = 8 * 1024;
export const MAX_ALERT_RULES = 64;

const TYPE = /^[a-z][a-z0-9_.-]{0,63}$/;
const MINUTES = /^([0-9]{1,5})m$/;
const RATE = /^([0-9]{1,4})\/([0-9]{1,5})m$/;

export interface InAppAlertRule {
  /** Suppress a repeat of the same alert inside this window; 0 disables. */
  dedupeWindowMs: number;
  rateLimit?: { max: number; windowMs: number };
  respectQuietHours: boolean;
  /** Whether a user may mute this alert type. */
  mutable: boolean;
}

export interface InAppAlertPlan {
  default: InAppAlertRule;
  types: Readonly<Record<string, InAppAlertRule>>;
}

export class InAppAlertPlanError extends Error {
  /** 1-based source line, when the error belongs to one. */
  readonly line?: number;

  constructor(message: string, line?: number) {
    super(line === undefined ? message : `line ${line}: ${message}`);
    this.name = 'InAppAlertPlanError';
    this.line = line;
  }
}

const DEFAULT_RULE: InAppAlertRule = { dedupeWindowMs: 0, respectQuietHours: true, mutable: true };

function parseRule(tokens: string[], line: number): InAppAlertRule {
  const rule: InAppAlertRule = { ...DEFAULT_RULE };
  const seen = new Set<string>();
  for (const token of tokens) {
    const [key, value = '', ...extra] = token.split('=');
    if (extra.length > 0 || seen.has(key)) throw new InAppAlertPlanError(`bad or repeated setting "${token}"`, line);
    seen.add(key);
    if (key === 'dedupe' && MINUTES.test(value)) {
      rule.dedupeWindowMs = Number(MINUTES.exec(value)![1]) * 60_000;
    } else if (key === 'max' && RATE.test(value)) {
      const [, max, minutes] = RATE.exec(value)!;
      if (Number(max) < 1 || Number(minutes) < 1) throw new InAppAlertPlanError('max must be positive', line);
      rule.rateLimit = { max: Number(max), windowMs: Number(minutes) * 60_000 };
    } else if ((key === 'quiet' || key === 'mute') && (value === 'on' || value === 'off')) {
      if (key === 'quiet') rule.respectQuietHours = value === 'on';
      else rule.mutable = value === 'on';
    } else {
      throw new InAppAlertPlanError(`unknown setting "${token}"`, line);
    }
  }
  return rule;
}

export function parseInAppAlertPlan(source: string): InAppAlertPlan {
  if (typeof source !== 'string') throw new InAppAlertPlanError('plan must be a string');
  if (new TextEncoder().encode(source).byteLength > MAX_ALERT_PLAN_BYTES) {
    throw new InAppAlertPlanError(`plan exceeds ${MAX_ALERT_PLAN_BYTES} bytes`);
  }
  const rules = new Map<string, InAppAlertRule>();
  source.split(/\r?\n/).forEach((raw, index) => {
    const text = raw.replace(/#.*$/, '').trim();
    if (!text) return;
    const line = index + 1;
    const [keyword, type = '', ...settings] = text.split(/\s+/);
    if (keyword !== 'alert' || !TYPE.test(type)) {
      throw new InAppAlertPlanError('expected `alert <type> [setting=value ...]`', line);
    }
    if (rules.has(type)) throw new InAppAlertPlanError(`duplicate alert type "${type}"`, line);
    if (rules.size >= MAX_ALERT_RULES) throw new InAppAlertPlanError(`plan exceeds ${MAX_ALERT_RULES} rules`, line);
    rules.set(type, parseRule(settings, line));
  });
  const fallback = rules.get('default') ?? { ...DEFAULT_RULE };
  rules.delete('default');
  return { default: fallback, types: Object.fromEntries(rules) };
}
