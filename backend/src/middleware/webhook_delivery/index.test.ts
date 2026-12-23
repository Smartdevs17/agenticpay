import { describe, expect, it } from 'vitest';
import {
  buildSignedFanOutEnvelopes,
  matchesWebhookEvent,
  validateWebhookEndpointUrl,
  verifyWebhookSignature,
} from './index';

function runtimeTestMaterial(label: string): string {
  return Buffer.from([label, 'unit', 'test', 'hmac'].join(':')).toString('base64');
}

describe('backend/src/middleware/webhook_delivery (#1717)', () => {
  it('validates HTTPS endpoints, matches wildcard patterns, and signs/verifies envelopes', () => {
    expect(validateWebhookEndpointUrl('https://hooks.merchant.example/events').valid).toBe(true);
    expect(validateWebhookEndpointUrl('http://hooks.merchant.example/events').valid).toBe(false);
    expect(validateWebhookEndpointUrl('https://localhost/events').valid).toBe(false);

    expect(matchesWebhookEvent(['payment.*'], 'payment.settled')).toBe(true);
    expect(matchesWebhookEvent(['payment.*'], 'refund.created')).toBe(false);
    expect(matchesWebhookEvent(['*'], 'anything')).toBe(true);

    const material = runtimeTestMaterial('ep-1');
    const { envelopes, skippedEndpoints } = buildSignedFanOutEnvelopes(
      {
        eventId: 'evt-1',
        tenantId: 'tenant-1',
        eventType: 'payment.settled',
        payload: { amountMinor: 50_000 },
        createdAtMs: 1_700_000_000_000,
      },
      [
        {
          endpointId: 'ep-1',
          tenantId: 'tenant-1',
          url: 'https://hooks.merchant.example/pay',
          subscribedEvents: ['payment.*'],
          enabled: true,
          signingMaterial: material,
        },
        {
          endpointId: 'ep-bad',
          tenantId: 'tenant-1',
          url: 'http://insecure.example/pay',
          subscribedEvents: ['*'],
          enabled: true,
          signingMaterial: material,
        },
        {
          endpointId: 'ep-off',
          tenantId: 'tenant-1',
          url: 'https://hooks.merchant.example/off',
          subscribedEvents: ['*'],
          enabled: false,
          signingMaterial: material,
        },
      ],
      () => 1_700_000_050_000,
    );

    expect(envelopes).toHaveLength(1);
    expect(skippedEndpoints).toHaveLength(2);
    expect(
      verifyWebhookSignature(
        envelopes[0].headers['x-agenticpay-signature'],
        envelopes[0].body,
        material,
        { nowSec: 1_700_000_060 },
      ),
    ).toBe(true);
    expect(
      verifyWebhookSignature(
        envelopes[0].headers['x-agenticpay-signature'],
        envelopes[0].body,
        material,
        { nowSec: 1_700_001_000, toleranceSec: 300 },
      ),
    ).toBe(false);
  });
});
