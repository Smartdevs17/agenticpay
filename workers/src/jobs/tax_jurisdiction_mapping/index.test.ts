import { describe, expect, it } from 'vitest';
import {
  TAX_AUDIT_GENESIS_HASH,
  TaxJurisdictionMappingJob,
  canonicalJson,
  computeTaxMinor,
  verifyTaxAuditChain,
  type SignedTaxAuditEntry,
  type TaxMappingTelemetryEvent,
} from './index';

const KEY_V1 = { keyId: 'tax-key-v1', secret: 'super-secret-signing-key-v1-32bytes!' };
const KEY_V2 = { keyId: 'tax-key-v2', secret: 'rotated-secret-signing-key-v2-32bytes!' };

function createJob(overrides: { now?: () => number; onEvent?: (e: TaxMappingTelemetryEvent) => void } = {}) {
  let tick = 1_700_000_000_000;
  return new TaxJurisdictionMappingJob({
    signingKey: KEY_V1,
    now: overrides.now ?? (() => (tick += 1000)),
    onEvent: overrides.onEvent,
  });
}

describe('TaxJurisdictionMappingJob', () => {
  it('computes exact minor-unit tax with half-up basis-point rounding', () => {
    expect(computeTaxMinor(10_000, 1900)).toBe(1_900); // 19.00%
    expect(computeTaxMinor(1_000, 725)).toBe(73); // 72.5 -> 73 (half-up)
    expect(computeTaxMinor(1_000, 1498)).toBe(150); // 149.8 -> 150
    expect(computeTaxMinor(500, 0)).toBe(0);
    expect(computeTaxMinor(0, 2000)).toBe(0);
  });

  it('produces deterministic canonical JSON regardless of key insertion order', () => {
    const a = canonicalJson({ b: 2, a: 1, nested: { z: true, m: 'ok' } });
    const b = canonicalJson({ nested: { m: 'ok', z: true }, a: 1, b: 2 });
    expect(a).toBe(b);
    expect(a).toBe('{"a":1,"b":2,"nested":{"m":"ok","z":true}}');
  });

  it('resolves US sub-national rules, category overrides, and non-taxing states', async () => {
    const events: TaxMappingTelemetryEvent[] = [];
    const job = createJob({ onEvent: (e) => events.push(e) });

    // US-NY SaaS -> 8.00%
    const nySaas = await job.map({
      idempotencyKey: 'idem-ny-1',
      tenantId: 'tenant-us',
      transactionId: 'tx-ny-1',
      amountMinor: 10_000,
      currency: 'USD',
      sellerCountry: 'US',
      billingCountry: 'US',
      billingRegion: 'NY',
      productCategory: 'saas',
      correlationId: 'trace-ny-1',
    });

    expect(nySaas.ok).toBe(true);
    expect(nySaas.decision?.jurisdictionCode).toBe('US-NY');
    expect(nySaas.decision?.taxTreatment).toBe('standard');
    expect(nySaas.decision?.effectiveRateBps).toBe(800);
    expect(nySaas.decision?.taxAmountMinor).toBe(800);
    expect(nySaas.decision?.grossAmountMinor).toBe(10_800);
    expect(nySaas.auditEntry?.seq).toBe(1);
    expect(nySaas.auditEntry?.prevHash).toBe(TAX_AUDIT_GENESIS_HASH);

    // US-CA SaaS -> 0% category override (zero_rated)
    const caSaas = await job.map({
      idempotencyKey: 'idem-ca-1',
      tenantId: 'tenant-us',
      transactionId: 'tx-ca-1',
      amountMinor: 10_000,
      currency: 'USD',
      sellerCountry: 'US',
      billingCountry: 'US',
      billingRegion: 'CA',
      productCategory: 'saas',
    });

    expect(caSaas.ok).toBe(true);
    expect(caSaas.decision?.jurisdictionCode).toBe('US-CA');
    expect(caSaas.decision?.taxTreatment).toBe('zero_rated');
    expect(caSaas.decision?.taxAmountMinor).toBe(0);

    // US-OR physical goods -> no_tax
    const orPhysical = await job.map({
      idempotencyKey: 'idem-or-1',
      tenantId: 'tenant-us',
      transactionId: 'tx-or-1',
      amountMinor: 5_000,
      currency: 'USD',
      sellerCountry: 'US',
      billingCountry: 'US',
      billingRegion: 'OR',
      productCategory: 'physical_goods',
    });

    expect(orPhysical.ok).toBe(true);
    expect(orPhysical.decision?.regime).toBe('NONE');
    expect(orPhysical.decision?.taxTreatment).toBe('no_tax');
    expect(orPhysical.decision?.grossAmountMinor).toBe(5_000);
    expect(events.map((e) => e.event)).toEqual([
      'tax_jurisdiction.mapped',
      'tax_jurisdiction.mapped',
      'tax_jurisdiction.mapped',
    ]);
  });

  it('applies cross-border B2B reverse charge, tax-exempt certificates, and detects location conflicts', async () => {
    const job = createJob();

    // Cross-border B2B US -> DE with valid VAT ID => reverse_charge (0%)
    const b2b = await job.map({
      idempotencyKey: 'idem-de-b2b',
      tenantId: 'tenant-eu',
      transactionId: 'tx-de-b2b',
      amountMinor: 25_000,
      currency: 'EUR',
      sellerCountry: 'US',
      billingCountry: 'DE',
      ipCountry: 'FR', // conflicts with billingCountry DE
      buyerTaxId: 'DE123456789',
      productCategory: 'saas',
    });

    expect(b2b.ok).toBe(true);
    expect(b2b.decision?.taxTreatment).toBe('reverse_charge');
    expect(b2b.decision?.effectiveRateBps).toBe(0);
    expect(b2b.decision?.taxAmountMinor).toBe(0);
    expect(b2b.decision?.evidence.locationConflict).toBe(true);

    // Domestic DE -> DE with VAT ID should NOT reverse charge (standard 19%)
    const domestic = await job.map({
      idempotencyKey: 'idem-de-dom',
      tenantId: 'tenant-eu',
      transactionId: 'tx-de-dom',
      amountMinor: 10_000,
      currency: 'EUR',
      sellerCountry: 'DE',
      billingCountry: 'DE',
      buyerTaxId: 'DE987654321',
    });

    expect(domestic.ok).toBe(true);
    expect(domestic.decision?.taxTreatment).toBe('standard');
    expect(domestic.decision?.effectiveRateBps).toBe(1900);
    expect(domestic.decision?.taxAmountMinor).toBe(1_900);

    // Tax-exempt certificate overrides standard rate
    const exempt = await job.map({
      idempotencyKey: 'idem-gb-exempt',
      tenantId: 'tenant-eu',
      transactionId: 'tx-gb-exempt',
      amountMinor: 15_000,
      currency: 'GBP',
      sellerCountry: 'GB',
      billingCountry: 'GB',
      taxExemptCertificateId: 'EXEMPT-CHARITY-2026',
    });

    expect(exempt.ok).toBe(true);
    expect(exempt.decision?.taxTreatment).toBe('exempt');
    expect(exempt.decision?.taxAmountMinor).toBe(0);

    const metrics = job.getMetrics();
    expect(metrics.reverseChargeCount).toBe(1);
    expect(metrics.exemptCount).toBe(1);
    expect(metrics.locationConflictCount).toBe(1);
  });

  it('deduplicates idempotent retries without duplicating signed audit entries', async () => {
    const job = createJob();
    const input = {
      idempotencyKey: 'idem-dup-1',
      tenantId: 'tenant-1',
      transactionId: 'tx-dup-1',
      amountMinor: 12_000,
      currency: 'KRW',
      sellerCountry: 'US',
      billingCountry: 'KR',
    };

    const first = await job.map(input);
    const second = await job.map(input);

    expect(first.ok).toBe(true);
    expect(first.deduplicated).toBe(false);
    expect(second.ok).toBe(true);
    expect(second.deduplicated).toBe(true);
    expect(second.code).toBe('MAPPED_DEDUPLICATED');
    expect(second.auditEntry?.entryId).toBe(first.auditEntry?.entryId);
    expect(job.getAuditTrail()).toHaveLength(1);
    expect(job.getMetrics().deduplicatedCount).toBe(1);
  });

  it('rejects invalid input and unsupported jurisdictions while recording signed audit entries', async () => {
    const job = createJob();

    const invalid = await job.map({
      idempotencyKey: 'idem-bad-1',
      tenantId: 'tenant-1',
      transactionId: 'tx-bad-1',
      amountMinor: -100,
      currency: 'USD',
      sellerCountry: 'US',
      billingCountry: 'US',
    });
    expect(invalid.ok).toBe(false);
    expect(invalid.status).toBe(400);
    expect(invalid.auditEntry?.action).toBe('mapping.rejected');

    const unsupported = await job.map({
      idempotencyKey: 'idem-zz-1',
      tenantId: 'tenant-1',
      transactionId: 'tx-zz-1',
      amountMinor: 1_000,
      currency: 'USD',
      sellerCountry: 'US',
      billingCountry: 'ZZ',
    });
    expect(unsupported.ok).toBe(false);
    expect(unsupported.status).toBe(422);
    expect(unsupported.code).toBe('UNSUPPORTED_JURISDICTION');
    expect(unsupported.auditEntry?.action).toBe('mapping.rejected');

    const verification = await job.verifyAuditTrail();
    expect(verification.valid).toBe(true);
    expect(verification.checkedCount).toBe(2);
  });

  it('verifies hash-chained audit trail across signing key rotations and detects tampering', async () => {
    const job = createJob();

    await job.map({
      idempotencyKey: 'idem-k1',
      tenantId: 'tenant-sec',
      transactionId: 'tx-k1',
      amountMinor: 10_000,
      currency: 'EUR',
      sellerCountry: 'US',
      billingCountry: 'FR',
    });

    // Rotate key and register a custom rule + map another transaction
    job.rotateSigningKey(KEY_V2);
    await job.registerRule({
      code: 'BR',
      country: 'BR',
      name: 'Brazil',
      regime: 'VAT',
      standardRateBps: 1700,
      supportsReverseCharge: false,
      ruleVersion: '2026.2',
    });
    await job.map({
      idempotencyKey: 'idem-k2',
      tenantId: 'tenant-sec',
      transactionId: 'tx-k2',
      amountMinor: 20_000,
      currency: 'BRL',
      sellerCountry: 'US',
      billingCountry: 'BR',
    });

    const trail = job.getAuditTrail();
    expect(trail).toHaveLength(3);
    expect(trail[0].keyId).toBe(KEY_V1.keyId);
    expect(trail[1].keyId).toBe(KEY_V2.keyId);
    expect(trail[2].keyId).toBe(KEY_V2.keyId);

    const validResult = await job.verifyAuditTrail();
    expect(validResult.valid).toBe(true);
    expect(validResult.checkedCount).toBe(3);

    // Tamper #1: mutate payload amount in entry 2
    const tamperedPayload: SignedTaxAuditEntry[] = trail.map((e, idx) =>
      idx === 2 ? { ...e, payload: { ...e.payload, taxAmountMinor: 0 } } : e,
    );
    const payloadCheck = await job.verifyAuditTrail(tamperedPayload);
    expect(payloadCheck.valid).toBe(false);
    expect(payloadCheck.findings.some((f) => f.kind === 'payload_tampered')).toBe(true);

    // Tamper #2: forge signature on entry 1
    const forgedSig: SignedTaxAuditEntry[] = trail.map((e, idx) =>
      idx === 0 ? { ...e, signature: 'f'.repeat(64) } : e,
    );
    const sigCheck = await job.verifyAuditTrail(forgedSig);
    expect(sigCheck.valid).toBe(false);
    expect(sigCheck.findings.some((f) => f.kind === 'signature_invalid')).toBe(true);

    // Tamper #3: delete middle entry -> breaks sequence & prevHash chain
    const deletedMiddle = [trail[0], trail[2]];
    const chainCheck = await verifyTaxAuditChain(deletedMiddle, {
      [KEY_V1.keyId]: KEY_V1.secret,
      [KEY_V2.keyId]: KEY_V2.secret,
    });
    expect(chainCheck.valid).toBe(false);
    expect(chainCheck.findings.some((f) => f.kind === 'sequence_mismatch')).toBe(true);
    expect(chainCheck.findings.some((f) => f.kind === 'chain_broken')).toBe(true);

    // Tamper #4: missing key in keyRing
    const unknownKeyCheck = await verifyTaxAuditChain(trail, { [KEY_V1.keyId]: KEY_V1.secret });
    expect(unknownKeyCheck.valid).toBe(false);
    expect(unknownKeyCheck.findings.some((f) => f.kind === 'unknown_key')).toBe(true);
  });
});
