// Token rotation service — Issue #512
// Implements NIST SP 800-63B-compliant refresh token rotation:
// - Opaque 32-byte refresh tokens, only SHA-256 hashes stored in DB
// - Token family tracking; reuse of a rotated token, once REUSE_GRACE_MS has passed,
//   revokes the entire family
// - Absolute TTL (configurable, default 30 days) + sliding expiration (default 7 days)
// - Redis blacklist for immediate family revocation
// - Access tokens are short-lived signed JWTs bound to their refresh family (#1014);
//   revoking a refresh token, a family or a user also revokes the access tokens minted
//   from it via the access-token revocation list.

import { randomBytes, createHash } from 'node:crypto';
import { prisma } from '../lib/prisma.js';
import { auditService } from '../services/auditService.js';
import { getSharedRateLimitRedis } from '../config/rate-limit-redis.js';
import { getJwtService } from './jwt.js';
import { accessTokenRevocationList } from './access-token-revocation.js';

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

export interface TokenRotationConfig {
  absoluteTtlMs: number;
  slidingTtlMs: number;
}

const DEFAULT_CONFIG: TokenRotationConfig = {
  absoluteTtlMs: 30 * 24 * 60 * 60 * 1000, // 30 days
  slidingTtlMs:   7 * 24 * 60 * 60 * 1000, // 7 days inactivity
};

/** Two tabs refreshing at once, or a retry after a lost reply, reuse a token this soon. Later reuse is treated as theft. */
export const REUSE_GRACE_MS = 10_000;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function hashToken(raw: string): string {
  return createHash('sha256').update(raw).digest('hex');
}

function generateRawToken(): string {
  return randomBytes(32).toString('hex');
}

const FAMILY_BLACKLIST_PREFIX = 'rt:revoked-family:';

async function isRevokedFamily(familyId: string): Promise<boolean> {
  try {
    const redis = await getSharedRateLimitRedis();
    if (redis) {
      const val = await redis.get(`${FAMILY_BLACKLIST_PREFIX}${familyId}`);
      return val !== null;
    }
  } catch { /* fall through to DB check */ }
  // DB fallback: check if any token in family is revoked with reason 'family_revoked'
  const count = await prisma.refreshToken.count({
    where: { familyId, revokeReason: 'family_revoked', revoked: true },
  });
  return count > 0;
}

/** Returns how many live refresh tokens this call revoked; 0 means the family had already ended or expired. */
async function revokeFamily(familyId: string, reason: string): Promise<number> {
  const absoluteTtlSec = Math.ceil(DEFAULT_CONFIG.absoluteTtlMs / 1000);
  try {
    const redis = await getSharedRateLimitRedis();
    if (redis) {
      await redis.set(
        `${FAMILY_BLACKLIST_PREFIX}${familyId}`,
        reason,
        'EX',
        absoluteTtlSec,
      );
    }
  } catch { /* continue to DB update */ }

  // Access tokens minted from this family must stop working now, not at their expiry.
  await accessTokenRevocationList.revokeFamily(familyId);

  // A rotation committing during the update leaves a new live token the update could not see, so look again.
  const now = new Date();
  const live = { familyId, revoked: false, absoluteExpiresAt: { gt: now }, slidingExpiresAt: { gt: now } };
  let revokedCount: number;
  do {
    const { count } = await prisma.refreshToken.updateMany({
      where: live,
      data: { revoked: true, revokedAt: new Date(), revokeReason: 'family_revoked' },
    });
    revokedCount = count;
  } while (revokedCount === 0 && (await prisma.refreshToken.count({ where: live })) > 0);
  return revokedCount;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export interface IssuedTokens {
  accessToken: string;
  accessTokenExpiresAt: Date;
  refreshToken: string;
  refreshTokenExpiresAt: Date;
}

function issueAccessToken(userId: string, tenantId: string, familyId: string) {
  return getJwtService().issue({ userId, tenantId, familyId });
}

/** Issue the first token pair when a user authenticates. */
export async function issueTokenFamily(
  userId: string,
  tenantId: string,
  config: TokenRotationConfig = DEFAULT_CONFIG,
): Promise<IssuedTokens> {
  const familyId = randomBytes(16).toString('hex');
  const rawRefresh = generateRawToken();
  const now = new Date();
  const absoluteExpiresAt = new Date(now.getTime() + config.absoluteTtlMs);
  const slidingExpiresAt = new Date(now.getTime() + config.slidingTtlMs);

  await prisma.refreshToken.create({
    data: {
      tokenHash: hashToken(rawRefresh),
      familyId,
      userId,
      tenantId,
      absoluteExpiresAt,
      slidingExpiresAt,
      lastUsedAt: now,
    },
  });

  void auditService.logAction({
    userId,
    action: 'token.family_issued',
    resource: 'refresh_token',
    details: { familyId, tenantId },
  });

  const access = issueAccessToken(userId, tenantId, familyId);
  return {
    accessToken: access.token,
    accessTokenExpiresAt: access.expiresAt,
    refreshToken: rawRefresh,
    refreshTokenExpiresAt: slidingExpiresAt,
  };
}

/** The sign-in a refresh token descends from. */
export interface TokenFamily {
  familyId: string;
  userId: string;
  tenantId: string;
}

export interface RotateResult {
  ok: true;
  family: TokenFamily;
  accessToken: string;
  accessTokenExpiresAt: Date;
  refreshToken: string;
  refreshTokenExpiresAt: Date;
}

export interface RotateError {
  ok: false;
  /** Keep in step with SessionRefreshRefusal in packages/payment-types, or the edge answers 502 for a new reason. */
  reason: 'not_found' | 'revoked' | 'expired' | 'already_rotated' | 'family_compromised';
  /** Set only when this call detected the reuse that ended a live family. */
  family?: TokenFamily;
}

/** Rotate a refresh token. Issues a new pair and invalidates the old token. */
export async function rotateRefreshToken(
  rawToken: string,
  config: TokenRotationConfig = DEFAULT_CONFIG,
): Promise<RotateResult | RotateError> {
  const tokenHash = hashToken(rawToken);
  const now = new Date();

  const existing = await prisma.refreshToken.findUnique({ where: { tokenHash } });

  if (!existing) {
    return { ok: false, reason: 'not_found' };
  }

  const family: TokenFamily = {
    familyId: existing.familyId,
    userId: existing.userId,
    tenantId: existing.tenantId,
  };

  if (existing.revoked) {
    // Signed-out and expired tokens were never exchanged for new ones, so reusing them is not theft.
    if (existing.revokeReason !== 'rotated') {
      return { ok: false, reason: existing.revokeReason === 'expired' ? 'expired' : 'revoked' };
    }
    if (existing.revokedAt && now.getTime() - existing.revokedAt.getTime() < REUSE_GRACE_MS) {
      return { ok: false, reason: 'already_rotated' };
    }
    // A rotated token was reused — this signals token theft. Revoke entire family.
    const revokedCount = await revokeFamily(existing.familyId, 'replay_detected');
    void auditService.logAction({
      userId: existing.userId,
      action: 'token.family_revoked',
      resource: 'refresh_token',
      details: { familyId: existing.familyId, reason: 'replay_detected', tenantId: existing.tenantId },
    });
    return { ok: false, reason: 'family_compromised', ...(revokedCount > 0 ? { family } : {}) };
  }

  // Check Redis blacklist first (fast path)
  if (await isRevokedFamily(existing.familyId)) {
    return { ok: false, reason: 'family_compromised' };
  }

  if (now > existing.absoluteExpiresAt || now > existing.slidingExpiresAt) {
    await prisma.refreshToken.update({
      where: { id: existing.id },
      data: { revoked: true, revokedAt: now, revokeReason: 'expired' },
    });
    return { ok: false, reason: 'expired' };
  }

  // Sign first: if this throws after the old token is spent, the user is signed out.
  const access = issueAccessToken(existing.userId, existing.tenantId, existing.familyId);

  // Issue new token in same family
  const rawNew = generateRawToken();
  const slidingExpiresAt = new Date(now.getTime() + config.slidingTtlMs);

  const newToken = await prisma.$transaction(async (tx) => {
    // Only the request that flips `revoked` may issue a successor; a concurrent one matches no row.
    const claimed = await tx.refreshToken.updateMany({
      where: { id: existing.id, revoked: false },
      data: { revoked: true, revokedAt: now, revokeReason: 'rotated' },
    });
    if (claimed.count === 0) return null;
    return tx.refreshToken.create({
      data: {
        tokenHash: hashToken(rawNew),
        familyId: existing.familyId,
        userId: existing.userId,
        tenantId: existing.tenantId,
        absoluteExpiresAt: existing.absoluteExpiresAt,
        slidingExpiresAt,
        lastUsedAt: now,
      },
    });
  });
  if (!newToken) {
    // Someone else changed the token since it was read: another refresh, or the end of the session.
    const current = await prisma.refreshToken.findUnique({ where: { id: existing.id } });
    return { ok: false, reason: current?.revokeReason === 'rotated' ? 'already_rotated' : 'revoked' };
  }

  void auditService.logAction({
    userId: existing.userId,
    action: 'token.rotated',
    resource: 'refresh_token',
    details: { familyId: existing.familyId, newTokenId: newToken.id, tenantId: existing.tenantId },
  });

  return {
    ok: true,
    family,
    accessToken: access.token,
    accessTokenExpiresAt: access.expiresAt,
    refreshToken: rawNew,
    refreshTokenExpiresAt: slidingExpiresAt,
  };
}

/** Revoke a specific token by its raw value. */
export async function revokeToken(rawToken: string, userId?: string): Promise<boolean> {
  const tokenHash = hashToken(rawToken);
  const token = await prisma.refreshToken.findUnique({ where: { tokenHash } });
  if (!token || token.revoked) return false;

  await prisma.refreshToken.update({
    where: { tokenHash },
    data: { revoked: true, revokedAt: new Date(), revokeReason: 'manual_revocation' },
  });
  // Logging out a session also ends the access tokens minted for it.
  await accessTokenRevocationList.revokeFamily(token.familyId);

  void auditService.logAction({
    userId: userId ?? token.userId,
    action: 'token.revoked',
    resource: 'refresh_token',
    details: { familyId: token.familyId, tenantId: token.tenantId },
  });

  return true;
}

/** Revoke all token families for a user (e.g., "sign out everywhere"). */
export async function revokeAllUserTokens(userId: string, tenantId: string): Promise<number> {
  // Get unique families to blacklist in Redis
  const families = await prisma.refreshToken.findMany({
    where: { userId, tenantId, revoked: false },
    select: { familyId: true },
    distinct: ['familyId'],
  });

  for (const { familyId } of families) {
    await revokeFamily(familyId, 'sign_out_all');
  }
  // Also covers access tokens whose family record was already pruned.
  await accessTokenRevocationList.revokeSubject(userId);

  const result = await prisma.refreshToken.updateMany({
    where: { userId, tenantId, revoked: false },
    data: { revoked: true, revokedAt: new Date(), revokeReason: 'sign_out_all' },
  });

  void auditService.logAction({
    userId,
    action: 'token.revoke_all',
    resource: 'refresh_token',
    details: { tenantId, count: result.count },
  });

  return result.count;
}

/** List active token families for a user (for session management UI). */
export async function listUserTokenFamilies(userId: string, tenantId: string) {
  const tokens = await prisma.refreshToken.findMany({
    where: { userId, tenantId, revoked: false },
    select: {
      familyId: true,
      createdAt: true,
      lastUsedAt: true,
      absoluteExpiresAt: true,
      slidingExpiresAt: true,
    },
    orderBy: { lastUsedAt: 'desc' },
  });

  // Deduplicate by familyId (take most recent per family)
  const seen = new Set<string>();
  return tokens.filter(t => {
    if (seen.has(t.familyId)) return false;
    seen.add(t.familyId);
    return true;
  });
}

/** Prune expired tokens from the DB (run periodically). */
export async function pruneExpiredTokens(): Promise<number> {
  const now = new Date();
  const result = await prisma.refreshToken.deleteMany({
    where: {
      OR: [
        { absoluteExpiresAt: { lt: now } },
        { slidingExpiresAt: { lt: now } },
      ],
    },
  });
  return result.count;
}
