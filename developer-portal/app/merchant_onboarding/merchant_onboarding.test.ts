import { describe, expect, it, vi } from 'vitest';
import { OPERATOR_COOKIE, STEP_UP_COOKIE } from '@/app/admin/guard';
import {
  createInMemoryOperatorSessionStore,
  createInMemoryStepUpSessionStore,
  createSecurityEvents,
  type Clock,
} from '@/lib/webauthn';
import {
  InMemoryOnboardingStore,
  MerchantOnboardingError,
  OnboardingStepError,
  createMerchantOnboarding,
  createMerchantOnboardingEvents,
  orderSteps,
  parseMerchantProfile,
  type OnboardingStep,
  type OnboardingStepContext,
} from '../../../ml-service/app/merchant_onboarding';
import {
  MerchantOnboardingConfigError,
  createOnboardingSteps,
  handleOnboardingCommand,
  handleOnboardingStatus,
  readOnboardingApiConfig,
  type MerchantOnboardingDeps,
} from './handler';

const MERCHANT = {
  merchantId: 'm_acme',
  legalName: 'Acme Payments Ltd',
  country: 'GB',
  contactEmail: 'Ops@Acme.example',
};

type Behaviour = (context: OnboardingStepContext) => Promise<Record<string, string> | void>;

function step(id: string, behaviour: Behaviour, options: Partial<Omit<OnboardingStep, 'id' | 'run'>> = {}) {
  const run = vi.fn(behaviour);
  return { step: { id, required: true, ...options, run } as OnboardingStep, run };
}

const ok = (output: Record<string, string> = {}): Behaviour => async () => output;
const transient = (): Behaviour => async () => {
  throw new OnboardingStepError('HTTP_503', 'unavailable', { retryable: true });
};
const permanent = (): Behaviour => async () => {
  throw new OnboardingStepError('HTTP_422', 'KYB rejected: registry mismatch', { retryable: false });
};

function harness(steps: OnboardingStep[]) {
  const lines: string[] = [];
  const events = createMerchantOnboardingEvents((line) => lines.push(line));
  const store = new InMemoryOnboardingStore();
  let clock = 1_000;
  const onboarding = createMerchantOnboarding({ steps, store, events, now: () => (clock += 5) });
  return { onboarding, events, store, lines, parsed: () => lines.map((line) => JSON.parse(line)) };
}

describe('merchant onboarding orchestration', () => {
  it('completes when every step succeeds and passes outputs and idempotency keys forward', async () => {
    const profile = step('profile', ok({ profileId: 'prof_1' }));
    const keys = step('api_keys', async ({ outputs }) => ({ keyPrefix: `apk_${outputs.profile.profileId}` }), { dependsOn: ['profile'] });
    const { onboarding, events, parsed } = harness([keys.step, profile.step]);

    const result = await onboarding.start({ ...MERCHANT }, { traceId: 'trace-1' });

    expect(result.outcome).toBe('completed');
    expect(result.pending).toEqual([]);
    expect(result.steps.map((s) => [s.stepId, s.status])).toEqual([
      ['profile', 'succeeded'],
      ['api_keys', 'succeeded'],
    ]);
    expect(result.steps[1].output).toEqual({ keyPrefix: 'apk_prof_1' });
    expect(keys.run.mock.calls[0][0]).toMatchObject({ idempotencyKey: 'm_acme:api_keys', attempt: 1 });
    expect(profile.run.mock.calls[0][0].merchant.contactEmail).toBe('ops@acme.example');
    expect(events.snapshot()).toMatchObject({
      'merchant_onboarding.step_succeeded.profile': 1,
      'merchant_onboarding.run_finished.completed': 1,
    });
    expect(parsed().at(-1)).toMatchObject({ service: 'merchant-onboarding', event: 'merchant_onboarding.run_finished', traceId: 'trace-1' });
  });

  it('retries a transient failure and succeeds within maxAttempts', async () => {
    let calls = 0;
    const kyb = step('kyb_verification', async () => {
      calls += 1;
      if (calls < 3) throw new Error('socket hang up');
      return { kybId: 'kyb_9' };
    });
    const { onboarding, events } = harness([kyb.step]);

    const result = await onboarding.start(MERCHANT);

    expect(result.outcome).toBe('completed');
    expect(result.steps[0]).toMatchObject({ status: 'succeeded', attempts: 3 });
    expect(result.steps[0].error).toBeUndefined();
    expect(events.snapshot()['merchant_onboarding.step_retried.kyb_verification']).toBe(2);
  });

  it('keeps finished work, skips dependants and reports partial when a required step stays unavailable', async () => {
    const profile = step('profile', ok({ profileId: 'prof_1' }));
    const kyb = step('kyb_verification', transient(), { dependsOn: ['profile'], maxAttempts: 2 });
    const payout = step('payout_account', ok(), { dependsOn: ['kyb_verification'] });
    const keys = step('api_keys', ok({ keyPrefix: 'apk_1' }), { dependsOn: ['profile'] });
    const { onboarding, events } = harness([profile.step, kyb.step, payout.step, keys.step]);

    const result = await onboarding.start(MERCHANT);

    expect(result.outcome).toBe('partial');
    expect(Object.fromEntries(result.steps.map((s) => [s.stepId, s.status]))).toEqual({
      profile: 'succeeded',
      kyb_verification: 'failed',
      payout_account: 'skipped',
      api_keys: 'succeeded',
    });
    expect(result.steps[1]).toMatchObject({ attempts: 2, retryable: true, errorCode: 'HTTP_503' });
    expect(result.steps[2]).toMatchObject({ blockedBy: 'kyb_verification', attempts: 0 });
    expect(payout.run).not.toHaveBeenCalled();
    expect(result.pending).toEqual(['kyb_verification', 'payout_account']);
    expect(result.needsAction).toEqual([]);
    expect(events.snapshot()['merchant_onboarding.step_skipped.payout_account']).toBe(1);
  });

  it('resumes only unfinished steps and never repeats succeeded ones', async () => {
    let kybUp = false;
    const profile = step('profile', ok({ profileId: 'prof_1' }));
    const kyb = step('kyb_verification', async () => {
      if (!kybUp) throw new OnboardingStepError('HTTP_503', 'down', { retryable: true });
      return { kybId: 'kyb_1' };
    }, { dependsOn: ['profile'], maxAttempts: 1 });
    const payout = step('payout_account', async ({ outputs }) => ({ account: `acct_for_${outputs.kyb_verification.kybId}` }), {
      dependsOn: ['kyb_verification'],
    });
    const { onboarding } = harness([profile.step, kyb.step, payout.step]);

    expect((await onboarding.start(MERCHANT)).outcome).toBe('partial');
    kybUp = true;
    const resumed = await onboarding.resume('m_acme');

    expect(resumed.outcome).toBe('completed');
    expect(resumed.runs).toBe(2);
    expect(profile.run).toHaveBeenCalledTimes(1);
    expect(kyb.run).toHaveBeenCalledTimes(2);
    expect(resumed.steps[1]).toMatchObject({ status: 'succeeded', attempts: 2 });
    expect(resumed.steps[2].output).toEqual({ account: 'acct_for_kyb_1' });
    await expect(onboarding.resume('m_acme')).rejects.toMatchObject({ code: 'ALREADY_COMPLETED' });
  });

  it('does not retry a permanent rejection and reports action_required', async () => {
    const kyb = step('kyb_verification', permanent(), { maxAttempts: 5 });
    const { onboarding } = harness([kyb.step]);

    const result = await onboarding.start(MERCHANT);

    expect(kyb.run).toHaveBeenCalledTimes(1);
    expect(result.outcome).toBe('action_required');
    expect(result.needsAction).toEqual(['kyb_verification']);
    expect(result.steps[0]).toMatchObject({ retryable: false, error: 'KYB rejected: registry mismatch' });
  });

  it('goes live with warnings when only an optional step fails', async () => {
    const keys = step('api_keys', ok());
    const webhook = step('webhook_endpoint', transient(), { required: false, dependsOn: ['api_keys'], maxAttempts: 1 });
    const { onboarding } = harness([keys.step, webhook.step]);

    const result = await onboarding.start(MERCHANT);

    expect(result.outcome).toBe('completed_with_warnings');
    expect(result.pending).toEqual(['webhook_endpoint']);
    expect((await onboarding.resume('m_acme')).outcome).toBe('completed_with_warnings');
  });

  it('times out a hung step, aborts its signal and treats it as retryable', async () => {
    let signal: AbortSignal | undefined;
    const hung = step('profile', (context) => {
      signal = context.signal;
      return new Promise(() => {});
    }, { timeoutMs: 10, maxAttempts: 1 });
    const { onboarding } = harness([hung.step]);

    const result = await onboarding.start(MERCHANT);

    expect(result.steps[0]).toMatchObject({ status: 'failed', errorCode: 'STEP_TIMEOUT', retryable: true });
    expect(signal?.aborted).toBe(true);
  });

  it('persists progress after each step so a crash mid-run loses nothing', async () => {
    const profile = step('profile', ok({ profileId: 'prof_1' }));
    const { onboarding, store } = harness([
      profile.step,
      step('api_keys', async () => {
        const saved = await store.load('m_acme');
        expect(saved?.steps[0].status).toBe('succeeded');
        return {};
      }, { dependsOn: ['profile'] }).step,
    ]);
    await onboarding.start(MERCHANT);
    expect((await onboarding.status('m_acme'))?.outcome).toBe('completed');
  });

  it('refuses concurrent runs, duplicate starts and unknown merchants', async () => {
    let release: () => void = () => {};
    const slow = step('profile', () => new Promise<void>((resolve) => (release = resolve)));
    const { onboarding, events } = harness([slow.step]);

    const first = onboarding.start(MERCHANT);
    await expect(onboarding.resume('m_acme')).rejects.toMatchObject({ code: 'ONBOARDING_IN_PROGRESS' });
    release();
    await first;
    await expect(onboarding.start(MERCHANT)).rejects.toMatchObject({ code: 'MERCHANT_EXISTS' });
    await expect(onboarding.resume('m_other')).rejects.toMatchObject({ code: 'MERCHANT_NOT_FOUND' });
    expect(await onboarding.status('m_other')).toBeNull();
    expect(events.snapshot()['merchant_onboarding.rejected.onboarding_in_progress']).toBe(1);
  });

  it('follows the current plan on resume when steps were added or removed', async () => {
    const store = new InMemoryOnboardingStore();
    const events = createMerchantOnboardingEvents(() => {});
    const legacy = step('legacy_check', transient(), { maxAttempts: 1 });
    const v1 = createMerchantOnboarding({ steps: [step('profile', ok()).step, legacy.step], store, events });
    expect((await v1.start(MERCHANT)).outcome).toBe('partial');

    const branding = step('branding', ok(), { required: false });
    const v2 = createMerchantOnboarding({ steps: [step('profile', ok()).step, branding.step], store, events });
    const result = await v2.resume('m_acme');

    expect(result.outcome).toBe('completed');
    expect(result.steps.map((s) => s.stepId)).toEqual(['profile', 'branding']);
  });

  it('validates merchant input strictly', () => {
    expect(() => parseMerchantProfile({ ...MERCHANT, country: 'gb' })).toThrow(MerchantOnboardingError);
    expect(() => parseMerchantProfile({ ...MERCHANT, contactEmail: 'nope' })).toThrow(/contactEmail/);
    expect(() => parseMerchantProfile({ ...MERCHANT, webhookUrl: 'http://acme.example/hook' })).toThrow(/https/);
    expect(() => parseMerchantProfile({ ...MERCHANT, role: 'admin' })).toThrow(/unknown field role/);
    expect(parseMerchantProfile({ ...MERCHANT, webhookUrl: 'https://acme.example/hook' }).webhookUrl).toBe('https://acme.example/hook');
  });

  it('rejects invalid plans before anything runs', () => {
    const noop = ok();
    expect(() => orderSteps([])).toThrow(/at least one step/);
    expect(() => orderSteps([step('a', noop, { dependsOn: ['b'] }).step, step('b', noop, { dependsOn: ['a'] }).step])).toThrow(/cycle/);
    expect(() => orderSteps([step('a', noop, { dependsOn: ['zzz'] }).step])).toThrow(/unknown step zzz/);
    expect(() => orderSteps([step('a', noop).step, step('a', noop).step])).toThrow(/twice/);
    expect(() => orderSteps([step('a', noop, { maxAttempts: 0 }).step])).toThrow(/maxAttempts/);
    expect(() =>
      orderSteps([step('opt', noop, { required: false }).step, step('req', noop, { dependsOn: ['opt'] }).step]),
    ).toThrow(/cannot depend on optional/);
  });
});

const API = { baseUrl: 'https://onboarding.test/v1', token: 'onboarding-token-0123456789' };

function apiFetcher(statuses: Record<string, number[]>) {
  return vi.fn(async (url: string | URL | Request) => {
    const stepId = String(url).split('/').pop()!;
    const queue = statuses[stepId] ?? [];
    const status = queue.length > 1 ? queue.shift()! : (queue[0] ?? 200);
    return status === 200
      ? new Response(JSON.stringify({ ref: `${stepId}_ref`, ignored: 42 }), { status })
      : new Response(JSON.stringify({ error: `${stepId} said no` }), { status });
  });
}

async function portal(fetcher: ReturnType<typeof apiFetcher>, options: { stepUp?: boolean; configured?: boolean } = {}) {
  const now = Date.parse('2026-12-20T10:00:00Z');
  const clock: Clock = { now: () => now };
  const operatorSessions = createInMemoryOperatorSessionStore({ clock });
  const stepUpSessions = createInMemoryStepUpSessionStore({ clock });
  const operator = await operatorSessions.issue('op-1');
  const stepUp = options.stepUp === false ? null : await stepUpSessions.issue({ operatorId: 'op-1', credentialId: 'cred-1' });
  const events = createMerchantOnboardingEvents(() => {});
  const deps: MerchantOnboardingDeps = {
    operatorSessions,
    stepUpSessions,
    events: createSecurityEvents({ write: () => {} }),
    clock,
    merchantOnboarding:
      options.configured === false
        ? null
        : { onboarding: createMerchantOnboarding({ steps: createOnboardingSteps({ ...API, fetcher }), events }), events },
  };
  const cookie = [`${OPERATOR_COOKIE}=${operator.sessionId}`, ...(stepUp ? [`${STEP_UP_COOKIE}=${stepUp.sessionId}`] : [])].join('; ');
  const post = (body: unknown) =>
    handleOnboardingCommand(
      new Request('https://portal.test/merchant_onboarding', {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json', 'x-trace-id': 'trace-9' },
        body: typeof body === 'string' ? body : JSON.stringify(body),
      }),
      deps,
    );
  const get = (merchantId: string, headers: Record<string, string> = { cookie }) =>
    handleOnboardingStatus(new Request(`https://portal.test/merchant_onboarding?merchantId=${merchantId}`, { headers }), deps);
  return { post, get, events };
}

describe('/merchant_onboarding endpoints', () => {
  it('onboards a merchant through the onboarding API with idempotency keys (200)', async () => {
    const fetcher = apiFetcher({});
    const { post } = await portal(fetcher);

    const response = await post({ action: 'start', merchant: { ...MERCHANT, webhookUrl: 'https://acme.example/hook' } });
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.outcome).toBe('completed');
    expect(fetcher).toHaveBeenCalledTimes(5);
    const [url, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://onboarding.test/v1/merchants/m_acme/onboarding/profile');
    expect(init.headers).toMatchObject({ authorization: `Bearer ${API.token}`, 'idempotency-key': 'm_acme:profile' });
    expect(body.steps[0].output).toEqual({ ref: 'profile_ref' });
  });

  it('skips the webhook call when the merchant has no webhook URL', async () => {
    const fetcher = apiFetcher({});
    const { post } = await portal(fetcher);
    const body = await (await post({ action: 'start', merchant: MERCHANT })).json();
    expect(fetcher).toHaveBeenCalledTimes(4);
    expect(body.steps.find((s: { stepId: string }) => s.stepId === 'webhook_endpoint').output).toEqual({ configured: 'false' });
  });

  it('answers 202 with the remaining steps when KYB is down, then 200 after resume', async () => {
    const fetcher = apiFetcher({ kyb_verification: [503, 503, 503, 200] });
    const { post, get } = await portal(fetcher);

    const first = await post({ action: 'start', merchant: MERCHANT });
    const firstBody = await first.json();
    expect(first.status).toBe(202);
    expect(firstBody.pending).toEqual(['kyb_verification', 'payout_account']);
    expect(firstBody.steps.find((s: { stepId: string }) => s.stepId === 'kyb_verification').error).toBe(
      'kyb_verification returned 503: kyb_verification said no',
    );

    const status = await get('m_acme');
    expect(status.status).toBe(200);
    expect((await status.json()).outcome).toBe('partial');

    const resumed = await post({ action: 'resume', merchantId: 'm_acme' });
    expect(resumed.status).toBe(200);
    expect((await resumed.json()).outcome).toBe('completed');
    const profileCalls = fetcher.mock.calls.filter(([url]) => String(url).endsWith('/profile'));
    expect(profileCalls).toHaveLength(1);
  });

  it('answers 422 when a required step is rejected, without retrying it', async () => {
    const fetcher = apiFetcher({ kyb_verification: [422] });
    const { post } = await portal(fetcher);
    const response = await post({ action: 'start', merchant: MERCHANT });
    expect(response.status).toBe(422);
    expect((await response.json()).needsAction).toEqual(['kyb_verification']);
    expect(fetcher.mock.calls.filter(([url]) => String(url).endsWith('/kyb_verification'))).toHaveLength(1);
  });

  it('treats network errors as retryable', async () => {
    const fetcher = vi.fn(async () => {
      throw new TypeError('fetch failed');
    });
    const { post } = await portal(fetcher as unknown as ReturnType<typeof apiFetcher>);
    const body = await (await post({ action: 'start', merchant: MERCHANT })).json();
    expect(body.outcome).toBe('partial');
    expect(body.steps[0]).toMatchObject({ errorCode: 'UPSTREAM_UNREACHABLE', retryable: true, attempts: 3 });
  });

  it('maps input and state errors to 4xx', async () => {
    const { post } = await portal(apiFetcher({}));
    expect((await post({ action: 'start', merchant: { ...MERCHANT, country: 'XXX' } })).status).toBe(400);
    expect((await post({ action: 'resume', merchantId: 'm_ghost' })).status).toBe(404);
    expect((await post({ action: 'delete', merchantId: 'm_acme' })).status).toBe(400);
    expect((await post('not json')).status).toBe(400);
    expect((await post({ action: 'start', merchant: { ...MERCHANT, legalName: 'x'.repeat(5000) } })).status).toBe(413);
    await post({ action: 'start', merchant: MERCHANT });
    expect((await post({ action: 'start', merchant: MERCHANT })).status).toBe(409);
  });

  it('requires step-up to start and an operator session to read', async () => {
    const fetcher = apiFetcher({});
    const { post, get } = await portal(fetcher, { stepUp: false });
    expect((await post({ action: 'start', merchant: MERCHANT })).status).toBe(403);
    expect(fetcher).not.toHaveBeenCalled();
    expect((await get('m_acme', {})).status).toBe(401);
    expect((await get('m_acme')).status).toBe(404);
  });

  it('fails closed with 503 when the onboarding API is not configured', async () => {
    const { post } = await portal(apiFetcher({}), { configured: false });
    expect((await post({ action: 'start', merchant: MERCHANT })).status).toBe(503);
    expect(() => readOnboardingApiConfig({ MERCHANT_ONBOARDING_API_URL: 'http://plain.test' })).toThrow(MerchantOnboardingConfigError);
    expect(() => readOnboardingApiConfig({ MERCHANT_ONBOARDING_API_URL: 'https://ok.test/', MERCHANT_ONBOARDING_API_TOKEN: 'short' })).toThrow(
      /at least 16/,
    );
    expect(
      readOnboardingApiConfig({ MERCHANT_ONBOARDING_API_URL: 'https://ok.test/v1/', MERCHANT_ONBOARDING_API_TOKEN: API.token }),
    ).toEqual({ baseUrl: 'https://ok.test/v1', token: API.token });
  });
});
