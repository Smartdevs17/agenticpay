import { describe, expect, it } from 'vitest';
import {
  TaxJurisdictionResolver,
  createTaxJurisdictionEvents,
  normalizeCountry,
  normalizeSubdivision,
  normalizeTaxJurisdictionForEvent,
  type JurisdictionStrategy,
} from './index.js';

describe('tax jurisdiction normalization', () => {
  it('uses the highest-priority strategy with usable evidence', () => {
    const resolver = new TaxJurisdictionResolver();
    expect(resolver.resolve({
      taxId: { country: 'UK' },
      billingAddress: { country: 'US', subdivision: 'ca' },
      ipGeo: { country: 'DE' },
    })).toEqual({
      country: 'GB',
      subdivision: null,
      jurisdiction: 'GB',
      source: 'tax_id',
      confidence: 'documented',
    });

    expect(resolver.resolve({
      taxId: { country: '??' },
      billingAddress: { country: 'us', subdivision: 'CA' },
      ipGeo: { country: 'DE' },
    })).toMatchObject({ jurisdiction: 'US-CA', source: 'billing_address' });
  });

  it('falls through missing or malformed signals and returns null when none resolve', () => {
    const resolver = new TaxJurisdictionResolver();
    expect(resolver.resolve({ billingAddress: { country: null }, shippingAddress: { country: 'FR' }, ipGeo: { country: 'DE' } }))
      .toMatchObject({ country: 'FR', source: 'shipping_address' });
    expect(resolver.resolve({ taxId: { country: 'XX' }, ipGeo: { country: '' } })).toBeNull();
  });

  it('normalises aliases and subdivision formats', () => {
    expect(normalizeCountry(' usa ')).toBe('US');
    expect(normalizeCountry('uae')).toBe('AE');
    expect(normalizeCountry('XYZ')).toBeNull();
    expect(normalizeSubdivision('US-ca')).toBe('CA');
    expect(normalizeSubdivision('12')).toBe('12');
    expect(normalizeSubdivision('california')).toBeNull();
  });

  it('dispatches to custom strategies registered later', () => {
    const custom: JurisdictionStrategy = {
      source: 'merchant_of_record',
      priority: 1,
      confidence: 'documented',
      resolve: () => ({ country: 'jp', subdivision: null, jurisdiction: 'jp', source: 'merchant_of_record', confidence: 'documented' }),
    };
    const resolver = new TaxJurisdictionResolver().register(custom);
    expect(resolver.sources()[0]).toBe('merchant_of_record');
    expect(resolver.resolve({ taxId: { country: 'US' } })).toMatchObject({ jurisdiction: 'JP', source: 'merchant_of_record' });
  });
});

describe('tax jurisdiction event observability', () => {
  it('emits normalized and unresolved events with counters', () => {
    const lines: string[] = [];
    const events = createTaxJurisdictionEvents((line) => lines.push(line));
    const resolver = new TaxJurisdictionResolver();

    const ok = normalizeTaxJurisdictionForEvent({
      eventId: 'evt_1',
      paymentId: 'pay_1',
      signals: { customerDeclared: { country: 'DE', subdivision: 'by' } },
    }, { resolver, events });
    const missing = normalizeTaxJurisdictionForEvent({
      eventId: 'evt_2',
      paymentId: 'pay_2',
      signals: {},
    }, { resolver, events });

    expect(ok).toMatchObject({ resolved: true, jurisdiction: { jurisdiction: 'DE-BY', source: 'customer_declared' } });
    expect(missing).toMatchObject({ resolved: false, jurisdiction: null });
    expect(JSON.parse(lines[0])).toMatchObject({ event: 'tax_jurisdiction.normalized', jurisdiction: 'DE-BY' });
    expect(JSON.parse(lines[1])).toMatchObject({ event: 'tax_jurisdiction.unresolved', reason: 'no_signal' });
    expect(events.snapshot()).toEqual({
      'tax_jurisdiction.normalized': 1,
      'tax_jurisdiction.unresolved.no_signal': 1,
    });
  });
});
