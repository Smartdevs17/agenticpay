import { describe, expect, it, vi } from 'vitest';
import {
  EscrowReleaseEventBus,
  buildEscrowReleaseEvent,
  createEscrowReleaseEventSink,
} from './escrow_release.js';

describe('escrow_release events (#1734)', () => {
  it('redacts accidental secret-like tokens in reasons and preserves structured metadata', () => {
    const event = buildEscrowReleaseEvent(
      {
        name: 'escrow_release.failed',
        escrowId: 'esc_001',
        tenantId: 'ten_001',
        jurisdiction: 'US-NY',
        rail: 'ach',
        reason: 'upstream rejected credential sk_live_1234567890abcdef',
        correlationId: 'corr_99',
      },
      () => 1_700_000_000_000,
    );

    expect(event.timestamp).toBe(1_700_000_000_000);
    expect(event.reason).toBe('upstream rejected credential [REDACTED]');
    expect(event.correlationId).toBe('corr_99');
  });

  it('tracks counters, emits JSON lines, and isolates failing subscribers/writers', () => {
    const lines: string[] = [];
    const bus = createEscrowReleaseEventSink(
      (line) => lines.push(line),
      () => 1_700_000_001_000,
    );

    const goodListener = vi.fn();
    const unsubscribe = bus.subscribe(goodListener);
    bus.subscribe(() => {
      throw new Error('subscriber crash');
    });

    bus.emit({
      name: 'escrow_release.routed',
      escrowId: 'esc_002',
      tenantId: 'ten_001',
      jurisdiction: 'DE',
      matchedRule: 'EEA',
      rail: 'sepa_instant',
      complianceTags: ['psd2'],
    });
    bus.emit({
      name: 'escrow_release.blocked',
      escrowId: 'esc_003',
      tenantId: 'ten_001',
      jurisdiction: 'IR',
      reason: 'jurisdiction_blocked',
    });

    unsubscribe();
    bus.emit({
      name: 'escrow_release.released',
      escrowId: 'esc_002',
      tenantId: 'ten_001',
      releaseId: 'rel_1',
    });

    expect(goodListener).toHaveBeenCalledTimes(2);
    expect(lines).toHaveLength(3);
    expect(JSON.parse(lines[0])).toMatchObject({
      service: 'escrow-release',
      event: 'escrow_release.routed',
      jurisdiction: 'DE',
      rail: 'sepa_instant',
    });
    expect(bus.snapshot()).toMatchObject({
      'escrow_release.routed': 1,
      'escrow_release.blocked': 1,
      'escrow_release.blocked.jurisdiction_blocked': 1,
      'escrow_release.released': 1,
    });
    expect(bus.history()).toHaveLength(3);

    const failingWriterBus = new EscrowReleaseEventBus({
      write: () => {
        throw new Error('disk full');
      },
      maxHistory: 1,
    });
    expect(() =>
      failingWriterBus.emit({
        name: 'escrow_release.released',
        escrowId: 'esc_004',
        tenantId: 'ten_001',
      }),
    ).not.toThrow();
    failingWriterBus.emit({
      name: 'escrow_release.released',
      escrowId: 'esc_005',
      tenantId: 'ten_001',
    });
    expect(failingWriterBus.history()).toHaveLength(1);
    expect(failingWriterBus.history()[0]?.escrowId).toBe('esc_005');
  });
});
