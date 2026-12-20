import type { ActivityPaymentRow, InvolvedProjectRow, RevenueTotalRow } from './rules.js';

/** Same call shape as `prisma.$queryRaw`: a tagged template that resolves to rows. */
export type RawQuery = <T>(strings: TemplateStringsArray, ...values: unknown[]) => Promise<T[]>;

export interface MerchantRecord {
  walletAddress: string | null;
  timeZone: string;
}

export interface MerchantDashboardRepository {
  findMerchant(userId: string, tenantId: string): Promise<MerchantRecord | null>;
  findInvolvedProjects(tenantId: string, wallet: string): Promise<InvolvedProjectRow[]>;
  sumRevenueByMonth(tenantId: string, wallet: string, since: Date, timeZone: string): Promise<RevenueTotalRow[]>;
  findRecentCompletedPayments(tenantId: string, wallet: string, limit: number): Promise<ActivityPaymentRow[]>;
}

// Wallets are compared case-insensitively (EVM addresses come in mixed case).
// The lower(...) expressions match the indexes added by the
// merchant_dashboard_metric migration, so keep them in sync.
// A refund row keeps the merchant as to_address although the money leaves them,
// so both payment queries skip refunds.
export function createSqlRepository(query: RawQuery): MerchantDashboardRepository {
  return {
    async findMerchant(userId, tenantId) {
      const rows = await query<MerchantRecord>`
        SELECT wallet_address AS "walletAddress", timezone AS "timeZone"
        FROM users
        WHERE id = ${userId} AND tenant_id = ${tenantId} AND deleted_at IS NULL
        LIMIT 1`;
      return rows[0] ?? null;
    },

    findInvolvedProjects(tenantId, wallet) {
      const address = wallet.toLowerCase();
      return query<InvolvedProjectRow>`
        SELECT status::text AS status,
               total_amount::text AS "totalAmount",
               currency,
               lower(freelancer_address) = ${address} AS "merchantIsFreelancer"
        FROM projects
        WHERE tenant_id = ${tenantId}
          AND deleted_at IS NULL
          AND (lower(freelancer_address) = ${address} OR lower(client_address) = ${address})`;
    },

    // created_at is a UTC timestamp without a zone.
    sumRevenueByMonth(tenantId, wallet, since, timeZone) {
      return query<RevenueTotalRow>`
        SELECT to_char(created_at AT TIME ZONE 'UTC' AT TIME ZONE ${timeZone}::text, 'YYYY-MM') AS month,
               currency,
               sum(amount)::text AS amount
        FROM payments
        WHERE tenant_id = ${tenantId}
          AND status = 'completed'
          AND type <> 'refund'
          AND deleted_at IS NULL
          AND lower(to_address) = ${wallet.toLowerCase()}
          AND created_at >= ${since}
        GROUP BY 1, 2`;
    },

    findRecentCompletedPayments(tenantId, wallet, limit) {
      return query<ActivityPaymentRow>`
        SELECT id, amount::text AS amount, currency, project_title AS "projectTitle", created_at AS "createdAt"
        FROM payments
        WHERE tenant_id = ${tenantId}
          AND status = 'completed'
          AND type <> 'refund'
          AND deleted_at IS NULL
          AND lower(to_address) = ${wallet.toLowerCase()}
        ORDER BY created_at DESC, id DESC
        LIMIT ${limit}`;
    },
  };
}
