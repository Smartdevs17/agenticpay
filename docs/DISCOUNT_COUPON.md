# Discount coupons and webhook fan-out

- `packages/plan-dsl/discount_coupon.ts`: tenant coupon plan parser.
- `packages/agent-sdk/discount_coupon/index.ts`: redemption ledger and
  webhook fan-out.

## Coupon plan

```
# comments start with '#'
coupon SAVE10 percent=10 min_subtotal=5000 max_discount=2000 currency=USD max_redemptions=100 per_customer=1 expires=2027-01-01T00:00:00Z -> orders, analytics
coupon FLAT5 fixed=500 currency=USD -> orders
```

Limits: 8 KB per plan, 32 coupons, 8 fan-out targets per coupon. Each coupon
sets exactly one of `percent` (1..100) or `fixed` (positive minor units).
`currency` is required for fixed coupons and optional for percent coupons.
Unknown keys, duplicate keys, duplicate targets and duplicate codes fail with
the source line number.

## Redemption

`CouponLedger.redeem(rule, input)` applies the discount in integer minor units
and enforces:

- validity window (`starts`, `expires`)
- currency match
- minimum subtotal
- total redemption limit and per-customer limit

Redemption is idempotent per order id: replaying the same order with the same
inputs returns the original application without using another redemption.
Reusing an order with different inputs is refused.

## Webhook fan-out

`fanOutCouponEvent` sends `discount_coupon.applied` to every fan-out target of
the coupon in parallel. Each delivery has:

- `x-coupon-event: discount_coupon.applied`
- `x-coupon-delivery: <eventId>:<targetId>`
- `x-coupon-signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<body>")>`

A failing target never blocks the others. Network errors, 408, 425, 429 and 5xx
are retried with backoff; other 4xx responses fail immediately. An optional
delivery log suppresses duplicate deliveries of the same event to the same
target. Fan-out logs `discount_coupon.fanout` and
`discount_coupon.webhook_failed` JSON lines.

## Tests

- `packages/plan-dsl/discount_coupon.test.ts`
- `packages/agent-sdk/discount_coupon/index.test.ts`
