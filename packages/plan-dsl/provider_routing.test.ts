import { describe, expect, it } from 'vitest';
import {
  AbuseReportIntake,
  MAX_PLAN_BYTES,
  MAX_RULES,
  ProviderRoutingError,
  createProviderRoutingEvents,
  createRoutingScope,
  parseRoutingPlan,
  resolveProviders,
  type QuarantineView,
  type RoutablePayment,
} from './provider_routing';

const PROVIDERS = ['soroban', 'evm', 'fiat', 'credit', 'instamojo', 'razorpay'];
const scope = createRoutingScope('tenant-a', PROVIDERS);
const PLAN = `
# INR goes to the Indian rails
route currency=INR -> instamojo, razorpay
route network=stellar currency=USDC|XLM max_amount=50000000 -> soroban
route network=ethereum|polygon|base -> evm   # EVM chains
default -> credit
`;
const none: QuarantineView = { isQuarantined: () => false };
const pay = (overrides: Partial<RoutablePayment> = {}): RoutablePayment => ({
  network: 'stellar',
  currency: 'USDC',
  amountMinor: 1_000n,
  ...overrides,
});

function errorOf(fn: () => unknown): ProviderRoutingError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(ProviderRoutingError);
    return error as ProviderRoutingError;
  }
  throw new Error('expected a ProviderRoutingError');
}

describe('parseRoutingPlan', () => {
  it('parses routes, alternatives, amounts and the default', () => {
    const events = createProviderRoutingEvents(() => {});
    const plan = parseRoutingPlan(PLAN, scope, events);
    expect(plan.tenantId).toBe('tenant-a');
    expect(plan.rules.map((r) => [r.line, r.providers])).toEqual([
      [3, ['instamojo', 'razorpay']],
      [4, ['soroban']],
      [5, ['evm']],
    ]);
    expect(plan.rules[1].match).toEqual({ network: ['stellar'], currency: ['USDC', 'XLM'], max_amount: 50_000_000n });
    expect(plan.defaultProviders).toEqual(['credit']);
    expect(events.snapshot()).toEqual({ 'provider_routing.plan_accepted': 1 });
  });

  it('rejects providers outside the tenant scope with the line number', () => {
    const narrow = createRoutingScope('tenant-b', ['credit', 'fiat']);
    const events = createProviderRoutingEvents(() => {});
    const error = errorOf(() => parseRoutingPlan(PLAN, narrow, events));
    expect(error.code).toBe('PROVIDER_OUT_OF_SCOPE');
    expect(error.line).toBe(3);
    expect(events.snapshot()).toEqual({ 'provider_routing.plan_rejected.PROVIDER_OUT_OF_SCOPE': 1 });
  });

  it.each([
    ['non-text source', 42, 'PLAN_SYNTAX'],
    ['a missing default', 'route currency=INR -> instamojo', 'PLAN_SYNTAX'],
    ['a rule after default', 'default -> credit\nroute currency=INR -> instamojo', 'PLAN_SYNTAX'],
    ['two arrows', 'route currency=INR -> instamojo -> razorpay\ndefault -> credit', 'PLAN_SYNTAX'],
    ['no arrow', 'route currency=INR instamojo\ndefault -> credit', 'PLAN_SYNTAX'],
    ['an unknown keyword', 'send currency=INR -> instamojo\ndefault -> credit', 'PLAN_SYNTAX'],
    ['a condition-less route', 'route -> credit\ndefault -> credit', 'PLAN_SYNTAX'],
    ['an unknown key', 'route country=IN -> instamojo\ndefault -> credit', 'PLAN_SYNTAX'],
    ['a prototype key', 'route __proto__=x -> instamojo\ndefault -> credit', 'PLAN_SYNTAX'],
    ['a duplicate key', 'route currency=INR currency=USD -> fiat\ndefault -> credit', 'PLAN_SYNTAX'],
    ['a lower-case currency', 'route currency=inr -> instamojo\ndefault -> credit', 'PLAN_SYNTAX'],
    ['a repeated alternative', 'route currency=INR|INR -> instamojo\ndefault -> credit', 'PLAN_SYNTAX'],
    ['a negative amount', 'route max_amount=-1 -> fiat\ndefault -> credit', 'PLAN_SYNTAX'],
    ['an inverted range', 'route min_amount=10 max_amount=5 -> fiat\ndefault -> credit', 'PLAN_SYNTAX'],
    ['a duplicate provider', 'route currency=INR -> instamojo, instamojo\ndefault -> credit', 'PLAN_SYNTAX'],
    ['too many providers', 'default -> soroban, evm, fiat, credit, razorpay', 'PLAN_SYNTAX'],
    ['an invalid provider id', 'default -> Credit', 'PLAN_SYNTAX'],
    ['a control character', 'route currency=INR -> instamojo\u0007\ndefault -> credit', 'PLAN_SYNTAX'],
    ['a bidi override', 'route currency=INR\u202e -> instamojo\ndefault -> credit', 'PLAN_SYNTAX'],
    ['too many alternatives', `route region=${'r1|r2|r3|r4|r5|r6|r7|r8|r9'} -> fiat\ndefault -> credit`, 'PLAN_SYNTAX'],
    ['an oversized source', `#${'x'.repeat(MAX_PLAN_BYTES)}\ndefault -> credit`, 'PLAN_TOO_LARGE'],
  ])('rejects %s', (_label, source, code) => {
    expect(errorOf(() => parseRoutingPlan(source, scope)).code).toBe(code);
  });

  it('caps the number of routes', () => {
    const routes = Array.from({ length: MAX_RULES + 1 }, (_, i) => `route region=r${i} -> fiat`).join('\n');
    const error = errorOf(() => parseRoutingPlan(`${routes}\ndefault -> credit`, scope));
    expect(error).toMatchObject({ code: 'PLAN_SYNTAX', line: MAX_RULES + 1 });
  });

  it('never throws anything but ProviderRoutingError on random input (fuzz)', () => {
    let seed = 0x1833;
    const rand = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed / 0x7fffffff;
    };
    const tokens = [
      'route', 'default', '->', ',', '|', '=', '#', ' ', '\n', 'currency', 'network', 'max_amount', 'min_amount',
      'INR', 'USDC', 'stellar', 'fiat', 'credit', 'evm', 'unknown', '-1', '999', '__proto__', '\u0000', 'é',
    ];
    let accepted = 0;
    for (let i = 0; i < 3000; i++) {
      const source =
        Array.from({ length: Math.floor(rand() * 40) }, () => tokens[Math.floor(rand() * tokens.length)]).join(
          rand() < 0.5 ? ' ' : '',
        ) + (rand() < 0.5 ? '\ndefault -> credit' : '');
      try {
        const plan = parseRoutingPlan(source, scope);
        accepted += 1;
        // Anything accepted only routes inside the scope.
        for (const provider of [...plan.rules.flatMap((r) => r.providers), ...plan.defaultProviders]) {
          expect(scope.allowedProviders.has(provider)).toBe(true);
        }
      } catch (error) {
        expect(error).toBeInstanceOf(ProviderRoutingError);
      }
    }
    expect(accepted).toBeGreaterThan(0);
  });
});

describe('resolveProviders', () => {
  const plan = parseRoutingPlan(PLAN, scope);

  it('takes the first matching route', () => {
    expect(resolveProviders(plan, pay({ currency: 'INR', network: 'razorpay' }), none)).toEqual({
      providers: ['instamojo', 'razorpay'],
      rule: 3,
      skipped: [],
    });
    expect(resolveProviders(plan, pay(), none).rule).toBe(4);
    expect(resolveProviders(plan, pay({ network: 'base', currency: 'USDC' }), none).providers).toEqual(['evm']);
  });

  it('respects amount bounds and falls back to default', () => {
    expect(resolveProviders(plan, pay({ amountMinor: 50_000_000n }), none).rule).toBe(4);
    expect(resolveProviders(plan, pay({ amountMinor: 50_000_001n }), none).rule).toBe('default');
    expect(resolveProviders(plan, pay({ network: 'solana', currency: 'SOL' }), none).providers).toEqual(['credit']);
  });

  it('skips quarantined providers and falls through to the next match', () => {
    const quarantine: QuarantineView = { isQuarantined: (_t, p) => p === 'instamojo' || p === 'soroban' };
    expect(resolveProviders(plan, pay({ currency: 'INR' }), quarantine)).toEqual({
      providers: ['razorpay'],
      rule: 3,
      skipped: ['instamojo'],
    });
    expect(resolveProviders(plan, pay(), quarantine)).toEqual({ providers: ['credit'], rule: 'default', skipped: ['soroban'] });
  });

  it('fails closed when every candidate is quarantined', () => {
    const events = createProviderRoutingEvents(() => {});
    const error = errorOf(() => resolveProviders(plan, pay(), { isQuarantined: () => true }, events));
    expect(error.code).toBe('ROUTE_UNAVAILABLE');
    expect(events.snapshot()).toEqual({ 'provider_routing.route_unavailable.all_quarantined': 1 });
  });

  it('rejects malformed payments', () => {
    expect(errorOf(() => resolveProviders(plan, pay({ amountMinor: -1n }), none)).code).toBe('INVALID_PAYMENT');
    expect(errorOf(() => resolveProviders(plan, { ...pay(), amountMinor: 5 as unknown as bigint }, none)).code).toBe(
      'INVALID_PAYMENT',
    );
  });
});

describe('AbuseReportIntake', () => {
  const report = (overrides: Record<string, unknown> = {}) => ({
    providerId: 'soroban',
    category: 'fraud',
    description: 'Settlements to this provider bounce back to unknown wallets.',
    evidenceUrls: ['https://evidence.example/case/1'],
    ...overrides,
  });

  function setup(options: ConstructorParameters<typeof AbuseReportIntake>[1] = {}) {
    let now = Date.parse('2026-12-18T10:00:00Z');
    let id = 0;
    const events = createProviderRoutingEvents(() => {});
    const scopes = new Map([['tenant-a', scope], ['tenant-b', createRoutingScope('tenant-b', PROVIDERS)]]);
    const intake = new AbuseReportIntake((t) => scopes.get(t), {
      now: () => now,
      events,
      newId: () => `report-${++id}`,
      ...options,
    });
    return { intake, events, advance: (ms: number) => (now += ms) };
  }
  const as = (reporterId: string, tenantId = 'tenant-a') => ({ reporterId, tenantId });

  it('quarantines a provider for one tenant after enough distinct reporters', () => {
    const { intake, events } = setup();
    expect(intake.submit(report(), as('op-1'))).toEqual({ status: 'accepted', reportId: 'report-1', quarantined: false });
    expect(intake.submit(report(), as('op-2')).quarantined).toBe(false);
    expect(intake.submit(report({ category: 'phishing' }), as('op-3')).quarantined).toBe(true);

    expect(intake.isQuarantined('tenant-a', 'soroban')).toBe(true);
    expect(intake.isQuarantined('tenant-b', 'soroban')).toBe(false);
    expect(intake.isQuarantined('tenant-a', 'evm')).toBe(false);
    expect(events.snapshot()['provider_routing.provider_quarantined.3_reporters']).toBe(1);

    // Routing honours it.
    const plan = parseRoutingPlan(PLAN, scope);
    expect(resolveProviders(plan, pay(), intake).providers).toEqual(['credit']);
  });

  it('counts one reporter once, however often they report', () => {
    const { intake } = setup();
    const first = intake.submit(report(), as('op-1'));
    expect(intake.submit(report({ category: 'malware' }), as('op-1'))).toEqual({
      status: 'duplicate',
      reportId: first.reportId,
      quarantined: false,
    });
    intake.submit(report(), as('op-2'));
    expect(intake.isQuarantined('tenant-a', 'soroban')).toBe(false);
  });

  it('only counts reports inside the window and lets quarantines expire', () => {
    const { intake, advance } = setup({ windowMs: 60_000, quarantineMs: 120_000 });
    intake.submit(report(), as('op-1'));
    intake.submit(report(), as('op-2'));
    advance(61_000);
    expect(intake.submit(report(), as('op-3')).quarantined).toBe(false);
    intake.submit(report(), as('op-4'));
    expect(intake.submit(report(), as('op-5')).quarantined).toBe(true);
    advance(120_000);
    expect(intake.isQuarantined('tenant-a', 'soroban')).toBe(false);
  });

  it('rate-limits a single reporter', () => {
    const { intake, events, advance } = setup({ reportsPerReporterPerHour: 2 });
    intake.submit(report({ providerId: 'evm' }), as('op-1'));
    intake.submit(report({ providerId: 'fiat' }), as('op-1'));
    expect(errorOf(() => intake.submit(report({ providerId: 'credit' }), as('op-1'))).code).toBe('RATE_LIMITED');
    expect(events.snapshot()['provider_routing.report_rejected.RATE_LIMITED']).toBe(1);
    advance(60 * 60 * 1000 + 1);
    expect(intake.submit(report({ providerId: 'credit' }), as('op-1')).status).toBe('accepted');
  });

  it('bounds stored reports per tenant', () => {
    const { intake } = setup({ maxReportsPerTenant: 3, reportsPerReporterPerHour: 100 });
    for (const provider of ['soroban', 'evm', 'fiat', 'credit']) intake.submit(report({ providerId: provider }), as('op-1'));
    expect(intake.reportsFor('tenant-a').map((r) => r.providerId)).toEqual(['evm', 'fiat', 'credit']);
  });

  it('can release a quarantine after review', () => {
    const { intake } = setup({ quarantineThreshold: 2 });
    intake.submit(report(), as('op-1'));
    intake.submit(report(), as('op-2'));
    expect(intake.release('tenant-a', 'soroban')).toBe(true);
    expect(intake.isQuarantined('tenant-a', 'soroban')).toBe(false);
  });

  it('never quarantines on a single reporter even if configured to', () => {
    const { intake } = setup({ quarantineThreshold: 1 });
    expect(intake.submit(report(), as('op-1')).quarantined).toBe(false);
  });

  it.each([
    ['a non-object', 'spam', 'INVALID_REPORT'],
    ['a reporter field in the body', report({ reporterId: 'op-9' }), 'INVALID_REPORT'],
    ['an unknown provider', report({ providerId: 'shadyco' }), 'PROVIDER_OUT_OF_SCOPE'],
    ['a malformed provider', report({ providerId: 'Soroban!' }), 'INVALID_REPORT'],
    ['an unknown category', report({ category: 'spam' }), 'INVALID_REPORT'],
    ['a short description', report({ description: 'bad' }), 'INVALID_REPORT'],
    ['a huge description', report({ description: 'x'.repeat(2001) }), 'INVALID_REPORT'],
    ['control characters', report({ description: 'bad provider \u0000 behaviour here' }), 'INVALID_REPORT'],
    ['too much evidence', report({ evidenceUrls: Array(6).fill('https://e.example/x') }), 'INVALID_REPORT'],
    ['http evidence', report({ evidenceUrls: ['http://e.example/x'] }), 'INVALID_REPORT'],
    ['javascript evidence', report({ evidenceUrls: ['javascript:alert(1)'] }), 'INVALID_REPORT'],
    ['evidence with credentials', report({ evidenceUrls: ['https://u:p@e.example/x'] }), 'INVALID_REPORT'],
  ])('rejects %s', (_label, body, code) => {
    const { intake } = setup();
    expect(errorOf(() => intake.submit(body, as('op-1'))).code).toBe(code);
  });

  it('rejects unauthenticated reporters and unknown tenants', () => {
    const { intake } = setup();
    expect(errorOf(() => intake.submit(report(), as(''))).code).toBe('INVALID_REPORT');
    expect(errorOf(() => intake.submit(report(), as('op-1', 'tenant-z'))).code).toBe('INVALID_SCOPE');
    expect(errorOf(() => intake.submit(report(), as('op-1', '../x'))).code).toBe('INVALID_SCOPE');
  });
});

describe('createRoutingScope', () => {
  it('validates the tenant and provider ids', () => {
    expect(errorOf(() => createRoutingScope('', ['credit'])).code).toBe('INVALID_SCOPE');
    expect(errorOf(() => createRoutingScope('t', ['Bad Id'])).code).toBe('INVALID_SCOPE');
    expect(errorOf(() => createRoutingScope('t', [])).code).toBe('INVALID_SCOPE');
  });
});
