import { describe, expect, it, vi } from 'vitest';
import { handleRefundWorkflow } from './index';

describe('refund workflow edge handler', () => {
  it('rejects invalid requests without calling the backend', async () => {
    const response = await handleRefundWorkflow(
      new Request('https://edge.test/api/v1/refund-workflow', {
        method: 'POST',
        body: JSON.stringify({ action: 'delete', refundId: 'refund-1' }),
      }),
      {},
    );

    expect(response.status).toBe(400);
  });

  it('rejects methods other than POST', async () => {
    const response = await handleRefundWorkflow(
      new Request('https://edge.test/api/v1/refund-workflow'),
      {},
    );

    expect(response.status).toBe(405);
  });

  it('forwards a valid evaluation through the backend with the caller identity', async () => {
    const fetcher = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ data: { decision: 'manual_review' } }), { status: 200 }),
    );
    vi.stubGlobal('fetch', fetcher);

    try {
      const response = await handleRefundWorkflow(
        new Request('https://edge.test/api/v1/refund-workflow', {
          method: 'POST',
          headers: {
            Authorization: 'Bearer user-session-token',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            action: 'evaluate',
            evaluation: { workspaceId: 'ws-1', paymentId: 'payment-1' },
          }),
        }),
        { API_BASE_URL: 'http://backend.test' },
      );

      expect(response.status).toBe(200);
      expect(fetcher).toHaveBeenCalledWith(
        'http://backend.test/api/v1/refunds-automated/evaluate',
        expect.objectContaining({ method: 'POST' }),
      );
      const options = fetcher.mock.calls[0][1] as RequestInit;
      expect(new Headers(options.headers).get('authorization')).toBe('Bearer user-session-token');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('returns an explicit unavailable response when the backend cannot be reached', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('connection refused')));
    try {
      const response = await handleRefundWorkflow(
        new Request('https://edge.test/api/v1/refund-workflow', {
          method: 'POST',
          body: JSON.stringify({
            action: 'process',
            refundId: 'refund-1',
          }),
        }),
        { API_BASE_URL: 'http://backend.test' },
      );

      expect(response.status).toBe(502);
      await expect(response.json()).resolves.toEqual({
        error: { code: 'REFUND_WORKFLOW_UNAVAILABLE' },
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
