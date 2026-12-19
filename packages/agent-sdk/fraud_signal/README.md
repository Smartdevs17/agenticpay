# Fraud signal

One definition of a fraud signal for every consumer (#1787).

Signals arrive in two shapes:

| Field | Risk service | Receipt (`contracts/receipt_chain`) |
| --- | --- | --- |
| Id | `id` | `signalId` |
| Confidence | `confidence`, 0 to 1 | `confidenceBps`, integer 0 to 10 000 |
| Time | `observedAt`, ISO-8601 string | `observedAt`, whole unix seconds |

`normaliseFraudSignal(input, observer?)` accepts either shape and returns one record:

```ts
interface NormalisedFraudSignal {
  id: string;
  transactionId: string;
  category: 'velocity' | 'device' | 'location' | 'identity' | 'behavior';
  severity: 'low' | 'medium' | 'high' | 'critical';
  confidenceBps: number;      // integer, 0 to 10 000
  observedAt: string;         // UTC ISO-8601 with milliseconds
  recommendedAction: 'monitor' | 'review' | 'block';
}
```

## Rules

- Ids and transaction references are non-empty strings of at most 128 characters.
- When both aliases are present (`id` and `signalId`, or `confidence` and `confidenceBps`), they must agree. A disagreement is reported as `conflicting` instead of picking one.
- Severity decides the action: `low` and `medium` monitor, `high` goes to review, `critical` blocks.
- Bad input never throws. The result is `{ ok: false, issues }`, listing every problem found with a `field`, a `code` (`not_an_object`, `missing`, `too_long`, `unknown_value`, `out_of_range`, `conflicting`, `invalid_time`) and a message, so a reviewer sees the whole picture at once.

## Observability

Pass a `FraudSignalObserver` to count outcomes:

- `onNormalised({ category, severity, action })`
- `onRejected({ codes, fields })`

The observer never receives signal or transaction ids, so it can feed metrics and logs directly.

## Consumers

- `mobile/src/screens/fraud_signal.ts` builds its screen model from the normalised record. On rejection it throws `FraudSignalError`, with the issues attached.

## Tests

```bash
npx vitest run packages/agent-sdk/fraud_signal mobile/src/screens/fraud_signal.test.ts
```
