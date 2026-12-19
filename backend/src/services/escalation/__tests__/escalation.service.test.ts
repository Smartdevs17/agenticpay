import { beforeEach, describe, expect, it, vi } from 'vitest';

const escalationRuleMock = vi.hoisted(() => ({
  count: vi.fn(),
  create: vi.fn(),
  findFirst: vi.fn(),
  updateMany: vi.fn(),
}));

vi.mock('../../../lib/prisma.js', () => ({
  prisma: {
    escalationRule: escalationRuleMock,
  },
}));

const { EscalationService } = await import('../escalation.service.js');

describe('EscalationService rule memoization', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('shares an in-flight lookup and memoizes the result per tenant and issue type', async () => {
    const service = new EscalationService();
    const rule = { id: 'rule-1', escalationChain: ['level_1', 'level_2'] };
    let resolveQuery!: (value: typeof rule) => void;
    escalationRuleMock.findFirst.mockReturnValue(new Promise((resolve) => {
      resolveQuery = resolve;
    }));

    const first = service.findRule('tenant-a', 'dispute', 'high');
    const second = service.findRule('tenant-a', 'dispute', 'high');
    resolveQuery(rule);

    await expect(Promise.all([first, second])).resolves.toEqual([rule, rule]);
    await expect(service.findRule('tenant-a', 'dispute', 'high')).resolves.toBe(rule);
    await service.findRule('tenant-b', 'dispute', 'high');

    expect(escalationRuleMock.findFirst).toHaveBeenCalledTimes(2);
  });

  it('invalidates cached rules after a tenant rule is updated', async () => {
    const service = new EscalationService();
    const oldRule = { id: 'rule-1', escalationChain: ['level_1'] };
    const newRule = { id: 'rule-1', escalationChain: ['level_1', 'level_2'] };
    escalationRuleMock.findFirst.mockResolvedValueOnce(oldRule).mockResolvedValueOnce(newRule);
    escalationRuleMock.updateMany.mockResolvedValue({ count: 1 });

    await expect(service.findRule('tenant-a', 'dispute', 'high')).resolves.toBe(oldRule);
    await service.updateRule('rule-1', 'tenant-a', { escalationChain: ['level_1', 'level_2'] });
    await expect(service.findRule('tenant-a', 'dispute', 'high')).resolves.toBe(newRule);

    expect(escalationRuleMock.findFirst).toHaveBeenCalledTimes(2);
  });

  it('does not cache failed lookups', async () => {
    const service = new EscalationService();
    const rule = { id: 'rule-1' };
    escalationRuleMock.findFirst.mockRejectedValueOnce(new Error('database unavailable')).mockResolvedValueOnce(rule);

    await expect(service.findRule('tenant-a', 'dispute', 'high')).rejects.toThrow('database unavailable');
    await expect(service.findRule('tenant-a', 'dispute', 'high')).resolves.toBe(rule);
    expect(escalationRuleMock.findFirst).toHaveBeenCalledTimes(2);
  });

  it('expires memoized rules after the short freshness window', async () => {
    vi.useFakeTimers();
    try {
      const service = new EscalationService();
      const firstRule = { id: 'rule-1' };
      const refreshedRule = { id: 'rule-2' };
      escalationRuleMock.findFirst.mockResolvedValueOnce(firstRule).mockResolvedValueOnce(refreshedRule);

      await expect(service.findRule('tenant-a', 'dispute', 'high')).resolves.toBe(firstRule);
      await vi.advanceTimersByTimeAsync(30_001);
      await expect(service.findRule('tenant-a', 'dispute', 'high')).resolves.toBe(refreshedRule);

      expect(escalationRuleMock.findFirst).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
