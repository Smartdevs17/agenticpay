import { describe, expect, it, vi } from 'vitest';
import { RefundWorkflowClientError, runRefundWorkflow } from '../refund_workflow';

describe('runRefundWorkflow', () => {
  it('uses the local edge endpoint and forwards the selected action', async () => {
    const fetcher = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ data: { id: 'refund-1' } }), { status: 200 }),
    );

    await expect(runRefundWorkflow(
      { action: 'process', refundId: 'refund-1' },
      { fetcher },
    )).resolves.toEqual({ data: { id: 'refund-1' } });

    expect(fetcher).toHaveBeenCalledWith(
      '/api/v1/refund-workflow',
      expect.objectContaining({ method: 'POST', credentials: 'include' }),
    );
  });

  it('surfaces backend failures to the caller', async () => {
    const fetcher = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: { message: 'Approval required' } }), { status: 403 }),
    );

    await expect(runRefundWorkflow(
      { action: 'process', refundId: 'refund-1' },
      { fetcher },
    )).rejects.toMatchObject<Partial<RefundWorkflowClientError>>({
      message: 'Approval required',
      status: 403,
    });
  });
});
