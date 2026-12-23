import { describe, expect, it, vi } from 'vitest';
import { createSqlRepository } from '../repository.js';

/** Records each query as one line of SQL with $1, $2... in place of its bound values. */
function setup(rows: unknown[] = []) {
  const calls: Array<{ sql: string; values: unknown[] }> = [];
  const query = vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const sql = strings.reduce((text, part, index) => `${text}$${index}${part}`);
    calls.push({ sql: sql.replace(/\s+/g, ' ').trim(), values });
    return rows as never[];
  });
  return { repository: createSqlRepository(query), calls };
}

describe('merchant dashboard SQL repository', () => {
  it('finds the merchant by user and tenant together, skipping deleted users', async () => {
    const merchant = { walletAddress: '0xAbC', timeZone: 'UTC' };
    const { repository, calls } = setup([merchant]);

    expect(await repository.findMerchant('user-1', 'tenant-1')).toEqual(merchant);
    expect(calls[0].sql).toContain('WHERE id = $1 AND tenant_id = $2 AND deleted_at IS NULL');
    expect(calls[0].values).toEqual(['user-1', 'tenant-1']);
  });

  it('returns null when no user matches', async () => {
    expect(await setup().repository.findMerchant('user-1', 'tenant-1')).toBeNull();
  });

  it('finds live projects in the tenant on either side, ignoring address case', async () => {
    const { repository, calls } = setup();

    await repository.findInvolvedProjects('tenant-1', '0xAbC');

    expect(calls[0].sql).toContain('lower(freelancer_address) = $1 AS "merchantIsFreelancer"');
    expect(calls[0].sql).toContain(
      'WHERE tenant_id = $2 AND deleted_at IS NULL AND (lower(freelancer_address) = $3 OR lower(client_address) = $4)',
    );
    expect(calls[0].values).toEqual(['0xabc', 'tenant-1', '0xabc', '0xabc']);
  });

  it("sums completed, non-refund payments to the merchant by month in the merchant's time zone", async () => {
    const { repository, calls } = setup();
    const since = new Date('2026-09-30T22:00:00Z');

    await repository.sumRevenueByMonth('tenant-1', '0xAbC', since, 'Europe/Berlin');

    expect(calls[0].sql).toContain("to_char(created_at AT TIME ZONE 'UTC' AT TIME ZONE $1::text, 'YYYY-MM') AS month");
    expect(calls[0].sql).toContain('sum(amount)::text AS amount');
    expect(calls[0].sql).toContain(
      "WHERE tenant_id = $2 AND status = 'completed' AND type <> 'refund' AND deleted_at IS NULL AND lower(to_address) = $3 AND created_at >= $4",
    );
    expect(calls[0].values).toEqual(['Europe/Berlin', 'tenant-1', '0xabc', since]);
  });

  it('lists the newest completed, non-refund payments to the merchant', async () => {
    const { repository, calls } = setup();

    await repository.findRecentCompletedPayments('tenant-1', '0xAbC', 5);

    expect(calls[0].sql).toContain(
      "WHERE tenant_id = $1 AND status = 'completed' AND type <> 'refund' AND deleted_at IS NULL AND lower(to_address) = $2 ORDER BY created_at DESC, id DESC LIMIT $3",
    );
    expect(calls[0].values).toEqual(['tenant-1', '0xabc', 5]);
  });
});
