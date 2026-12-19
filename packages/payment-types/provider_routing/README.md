# Signed provider routing intents

The router may send a payment only to a provider the paying agent approved, in
an intent the agent signed. A compromised router, proxy or client cannot add a
provider, change the amount, replay an old intent or reuse another agent's
key.

- Types and verification: `packages/payment-types/provider_routing/index.ts`
- Agent signer: `packages/agent-sdk/provider_routing.ts`

## Intent

```json
{
  "version": 1,
  "agentId": "agent-7",
  "tenantId": "tenant-1",
  "paymentId": "pay_123",
  "amountMinor": "2500",
  "currency": "USD",
  "allowedProviders": ["stripe", "adyen"],
  "nonce": "3q2-7wAAAAAAAAAAAAAAAA",
  "issuedAt": 1800000000,
  "expiresAt": 1800000060
}
```

- `amountMinor` is a decimal string, so amounts above 2^53 survive JSON.
- `allowedProviders` lists 1 to 8 unique slugs, most preferred first. The
  order is signed.
- The lifetime (`expiresAt - issuedAt`) is at most 300 s. The SDK default is
  60 s.
- Unknown fields are refused, so nothing unsigned can ride along.

The agent sends the intent in an envelope:
`{ alg: "Ed25519", kid, intent, signature }`. The signature is an Ed25519
signature over `"agenticpay.provider-routing.v1\n" + canonicalJSON(intent)`,
base64url encoded. The canonical JSON keeps the field order shown above and
has no whitespace. Over HTTP, send
`x-agenticpay-routing-intent: <encodeSignedRoutingIntent(envelope)>`.

## Agent side

```ts
import { createRoutingIntent, generateRoutingKeyPair, signRoutingIntent, encodeSignedRoutingIntent, ROUTING_INTENT_HEADER } from '../agent-sdk/provider_routing';

const { privateKey, publicKeySpki } = await generateRoutingKeyPair(); // register publicKeySpki for kid
const intent = createRoutingIntent({ agentId, tenantId, paymentId, amountMinor: 2500n, currency: 'USD', allowedProviders: ['stripe', 'adyen'] });
const signed = await signRoutingIntent(intent, { privateKey, kid: 'agent-7-2026-12' });
headers[ROUTING_INTENT_HEADER] = encodeSignedRoutingIntent(signed);
```

## Router side

```ts
const intent = await verifyRoutingIntent(decodeSignedRoutingIntent(header), {
  resolveKey: (kid) => keys.get(kid),          // { key: CryptoKey, agentId }
  decision: { tenantId, paymentId, amountMinor, currency, provider: chosen },
  nowSeconds: Math.floor(Date.now() / 1000),
  amountCapMinor: tenantCap,                   // optional
  consumeNonce: (agentId, nonce, exp) => redis.set(`ri:${agentId}:${nonce}`, '1', { NX: true, EXAT: exp }).then(Boolean),
  metrics, onEvent,
});
```

The checks run in this order. Each failure throws `RoutingIntentError` with
the code shown.

| Check | Code |
| --- | --- |
| Envelope and intent shape | `MALFORMED` |
| `kid` is registered | `UNKNOWN_KEY` |
| Key belongs to `intent.agentId` | `AGENT_MISMATCH` |
| Signature | `BAD_SIGNATURE` |
| Lifetime ≤ 300 s | `TOO_LONG_LIVED` |
| `issuedAt` not in the future (5 s skew allowed) | `NOT_YET_VALID` |
| `expiresAt` in the future | `EXPIRED` |
| Same tenant and payment | `TENANT_MISMATCH`, `PAYMENT_MISMATCH` |
| Chosen provider is allowed | `PROVIDER_NOT_ALLOWED` |
| Same amount and currency | `AMOUNT_MISMATCH` |
| Under the tenant cap | `AMOUNT_EXCEEDS_CAP` |
| Nonce is unused, checked last so a refused intent can be resent | `REPLAYED` |

If the preferred provider is down, try the next allowed provider with the same
intent. That is why the nonce is only spent once a provider has been chosen and
every other check has passed.

## Observability

`createRoutingIntentMetrics()` counts verified intents and rejections by code.
`onEvent` receives `routing_intent.verified` (agent, kid, payment, provider)
and `routing_intent.rejected` (code, kid, payment). Alert on
`PROVIDER_NOT_ALLOWED`, `BAD_SIGNATURE` and `REPLAYED`, which mean someone is
trying to steer a payment.

## Tests

```sh
make test-provider-routing-intents
```
