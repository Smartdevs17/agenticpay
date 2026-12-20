# Escrow release with jurisdictional routing

`createEscrowReleaseService({ policy, ledger, rails })` pays out a funded
escrow. Routing depends on the payee's jurisdiction. Events are defined in
`backend/src/events/escrow_release.ts`.

## Routing policy

`parseJurisdictionRoutingPolicy(rules)` validates the policy:

```ts
[
  { jurisdiction: '*', rails: ['swift'] },
  { jurisdiction: 'US', rails: ['ach', 'swift'], withholdingBps: 2400 },
  { jurisdiction: 'US-CA', rails: ['ach', 'swift'], withholdingBps: 700, holdSeconds: 172800 },
  { jurisdiction: 'DE', rails: ['sepa'], reviewAboveMinor: '1000000', approvalsRequired: 2, assets: ['EUR', 'USDC'] },
  { jurisdiction: 'KP', blocked: true },
]
```

| Field | Default | Meaning |
| --- | --- | --- |
| `jurisdiction` | — | ISO 3166-2 (`US-CA`), ISO 3166-1 (`US`) or `*` |
| `rails` | — | Payout rails in order of preference. An open jurisdiction needs at least one. |
| `holdSeconds` | 0 | Minimum time between funding and release |
| `withholdingBps` | 0 | Amount withheld, in basis points of the escrow amount |
| `reviewAboveMinor` | none | Amounts above this need approval |
| `approvalsRequired` | 1 | Number of distinct `approvedBy` ids needed above the threshold |
| `assets` | all | Assets that may be paid out in this jurisdiction |
| `blocked` | false | No payouts at all |

The most specific rule wins: `US-CA`, then `US`, then `*`. A blocked rule is
final: it never falls through to `*`. If no rule matches and there is no `*`,
the release is blocked with `no_route`. Every rail named in the policy must be
configured, or the service refuses to start.

## Releasing

```ts
await service.release(
  { escrowId, releaseId, payee: { jurisdiction: 'US-CA', accountRef }, approvedBy: ['ops_1'] },
  { correlationId },
);
```

| Status | Meaning | Retry with the same `releaseId`? |
| --- | --- | --- |
| `released` | Paid. `rail`, `railReference`, `netMinor` and `withheldMinor` are set. | Returns the same decision |
| `held` | Still inside the hold period. Check `releasableAt`. | Yes, after `releasableAt` |
| `review_required` | Above `reviewAboveMinor` with too few approvers | Yes, with `approvedBy` |
| `blocked` | `jurisdiction_blocked`, `no_route` or `asset_not_permitted` | No, the decision is final |
| `failed` | Every rail failed, or a rail rejected the payee | Only when `retryable` is true |

The rail is paid `netMinor`, which is the amount minus the withholding,
rounded down. Each rail call uses the idempotency key `escrow_release:{releaseId}`.

### Rail failover

A rail reports the outcome of a failure by throwing `RailError`:

- `not_sent`: the payment did not leave. The service tries the next rail.
- `rejected`: the rail refused the payee or the amount. The release fails and
  cannot be retried.
- `unknown`, or any other error: the payment may have gone out. The release
  fails with `pinnedRail`. A retry goes only to that rail, with the same
  idempotency key, so an escrow cannot be paid on two rails.

### Partial failure after a payout

If a rail pays but `ledger.markReleased` fails, the decision is still
`released`, with `escrowUpdated: false`, and an `escrow_release.failed` event is
emitted. Retrying the same `releaseId` only updates the ledger again. It does
not pay a second time.

### Errors

| Code | HTTP | Cause |
| --- | --- | --- |
| `INVALID_INPUT` | 400 | Malformed request |
| `ESCROW_NOT_FOUND` | 404 | Unknown escrow |
| `ESCROW_NOT_RELEASABLE` | 409 | The escrow is not `funded`, for example disputed or already released |
| `RELEASE_CONFLICT` | 409 | The `releaseId` was already used for another escrow or payee |
| `RELEASE_IN_PROGRESS` | 409 | Another release of this escrow is running |
| `INVALID_POLICY` | 500 | Bad policy or rail configuration |

`ESCROW_RELEASE_HTTP_STATUS` maps each code to its HTTP status.

## Observability

Each decision is written as one JSON line with `service: "escrow-release"`.
Counters are keyed both by event and by `<event>.<jurisdiction>`:
`escrow_release.released`, `.held`, `.review_required`, `.blocked`, `.failed`,
`.rail_failover` and `.rejected`. Each payout attempt produces an
`escrow_release.execute` trace span with the rail and attempt count. The payee's
`accountRef` is never logged.

Alert on `escrow_release.failed` events that have `pinnedRail` set (the payout
outcome needs reconciling), on any `escrow_ledger_update_failed` reason, and on
a rising rate of `rail_failover` for one jurisdiction.

## Tests

`backend/src/services/escrow_release/index.test.ts`
