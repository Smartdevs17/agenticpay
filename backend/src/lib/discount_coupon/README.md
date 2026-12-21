# Shared discount coupon core and webhook receiver

## Core (`backend/src/lib/discount_coupon/index.ts`)

Dependency free coupon logic with bigint minor units:

- `validateCouponDefinition` accepts percent (1-100) or fixed (positive) coupons,
  optional currency, minimum subtotal, percent-only max discount, start and
  expiry timestamps and max redemptions
- `evaluateCoupon(definition, { subtotalMinor, currency, nowSeconds })` returns
  `{ ok: true, discountMinor, totalMinor }` or a typed refusal
  (`NOT_STARTED`, `EXPIRED`, `CURRENCY_MISMATCH`, `BELOW_MINIMUM`)
- discounts are capped at `maxDiscountMinor` and never exceed the subtotal

## Webhook (`backend/src/webhooks/discount_coupon.ts`)

`DiscountCouponWebhookReceiver.handle(rawBody, signature)` verifies
`x-discount-coupon-signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<body>")>`
with secrets from `DISCOUNT_COUPON_WEBHOOK_SECRETS` (300 s tolerance) and
dispatches:

- `coupon.redeemed`: `{ redemptionId, code, orderId, customerId, currency, subtotalMinor }`
  evaluates the coupon, enforces `maxRedemptions` across active redemptions and
  returns `discountMinor` and `totalMinor`
- `coupon.voided`: `{ redemptionId, reason? }` marks a redemption voided and
  frees its usage slot

Redemptions are idempotent by `redemptionId`; event ids are processed once and
retries return `duplicate: true`. Unknown coupons return `404`, limit and time
window refusals return `409`, malformed data returns `422`. Logs
`discount_coupon.applied`, `discount_coupon.refused`, `discount_coupon.duplicate`
and `discount_coupon.signature_rejected` JSON lines with counters.

Tests: `backend/src/webhooks/__tests__/discount_coupon.test.ts`.
