-- Issue #1793: indexes for the merchant dashboard metric queries.
-- Wallets are matched case-insensitively, so the indexes are on lower(address).
-- Prisma cannot declare expression or partial indexes; they live only here.

CREATE INDEX IF NOT EXISTS "projects_tenant_freelancer_lower_idx"
  ON "projects" ("tenant_id", lower("freelancer_address"))
  WHERE "deleted_at" IS NULL;

CREATE INDEX IF NOT EXISTS "projects_tenant_client_lower_idx"
  ON "projects" ("tenant_id", lower("client_address"))
  WHERE "deleted_at" IS NULL;

CREATE INDEX IF NOT EXISTS "payments_tenant_recipient_completed_idx"
  ON "payments" ("tenant_id", lower("to_address"), "created_at")
  WHERE "status" = 'completed' AND "deleted_at" IS NULL;
