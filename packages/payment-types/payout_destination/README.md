# Payout destination with per-region routing

Per-region payout destination routing and the mobile setup screen controller live under:

- `packages/payment-types/payout_destination/index.ts` — `PayoutRegionRouter`, regional corridors (`US`, `UK`, `EEA`, `SG`, `LATAM`, `AFRICA`), rail validation, sensitive-field masking, and `payout_destination.*` telemetry
- `mobile/src/screens/payout_destination.ts` — `PayoutDestinationScreenController` state machine driving region selection, masked destination saves, and field-level error reporting

## Safety & routing guarantees

- Fails closed on sanctioned countries (`403 REGION_BLOCKED`) and unmapped countries (`422 UNSUPPORTED_REGION`).
- Validates per-rail credentials (`bank_ach`, `bank_sepa`, `bank_fps`, `stellar_wallet`, `mobile_money`), rejects Stellar secret seeds (`SECRET_KEY_REJECTED`), and ensures raw account numbers / IBANs never appear in returned models or logs.

## Tests

- `packages/payment-types/payout_destination/index.test.ts`
- `mobile/src/screens/payout_destination.test.ts`
