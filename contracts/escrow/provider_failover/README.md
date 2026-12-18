# Provider failover with short-lived scoped tokens

`ProviderFailover.sol` moves a payment from one provider to another only with
an EIP-712 `FailoverIntent` signed by its `authorizedSigner`. Before the signer
signs, the operator must present a token that authorises that one failover
and nothing else.

```
operator ──POST /api/v1/provider-failover/token──▶ edge worker
          (role provider:failover:execute)            │ Ed25519 token, ≤ 120 s,
                                                      │ bound to payment/from/to/executor, jti
operator ──token + request──▶ escrow signer (contracts/escrow/provider_failover.ts)
                              │ verify token, spend jti, build intent (deadline ≤ token exp)
                              ▼
executor ──executeFailover(intent, signature)──▶ ProviderFailover.sol
```

## Token

The worker (`workers/src/handlers/provider_failover`) issues the token to an
authenticated caller that holds the `provider:failover:execute` role.

| Field | Value |
| --- | --- |
| header | `{"alg":"EdDSA","typ":"failover+jwt","kid":"<PROVIDER_FAILOVER_TOKEN_KEY_ID>"}` |
| `iss` / `aud` | `agenticpay-failover-worker` / `agenticpay-escrow-signer` |
| `scope` | `provider:failover:execute` |
| `sub` | the operator's user id |
| `paymentId`, `fromProvider`, `toProvider` | bytes32 hex, lower case |
| `executor` | the address that will call `executeFailover` |
| `iat`, `exp` | `exp - iat` defaults to 60 s and is never more than 120 s |
| `jti` | random UUID, single use |

Request:

```http
POST /api/v1/provider-failover/token
Authorization: Bearer <session>
Content-Type: application/json

{"paymentId":"0x…","fromProvider":"0x…","toProvider":"0x…","executor":"0x…"}
```

| Status | `error.code` | When |
| --- | --- | --- |
| 200 | | `{ data: { token, tokenType: "Bearer", expiresAt, scope } }`, `Cache-Control: no-store` |
| 400 | `INVALID_FAILOVER_REQUEST` | Zero or malformed ids, identical providers, extra fields |
| 401 | `AUTHENTICATION_REQUIRED` | No authenticated user |
| 403 | `INSUFFICIENT_FAILOVER_SCOPE` | User lacks `provider:failover:execute` |
| 405 | `METHOD_NOT_ALLOWED` | Not a POST request |
| 413 | `REQUEST_TOO_LARGE` | Body over 4 KiB |
| 503 | `FAILOVER_SIGNING_UNAVAILABLE` | Signing key not configured or unusable |

## Escrow signer

`authorizeProviderFailover(token, options)`:

1. Verifies the Ed25519 signature with the key ring for the token's `kid`
   (`importFailoverPublicKeys`). During a key rotation the ring holds both the
   old and the new key.
2. Checks issuer, audience and scope; that the lifetime is at most 120 s; that
   the token is not expired or issued in the future (5 s skew allowed); and
   that the token is bound to exactly the requested payment, providers and
   executor.
3. Spends the `jti` through `consumeJti`. Back it with an atomic store, such
   as Redis `SET NX EX` or a Durable Object. A token rejected for another
   reason is not spent.
4. Builds the intent with `deadline = min(token.exp, now + 1h)`, so the
   on-chain authority expires with the token. It then signs the intent and
   refuses a signature the contract would reject (high-s, or `v` other than
   27/28).

`failoverIntentDigest` is the exact hash `ProviderFailover.sol` recovers from.
The tests check it against ethers' `TypedDataEncoder`.

Every error is a `FailoverTokenError` with a `code`: `TOKEN_MALFORMED`,
`TOKEN_UNKNOWN_KEY`, `TOKEN_BAD_SIGNATURE`, `TOKEN_WRONG_AUDIENCE`,
`TOKEN_WRONG_SCOPE`, `TOKEN_NOT_YET_VALID`, `TOKEN_EXPIRED`,
`TOKEN_TOO_LONG_LIVED`, `TOKEN_BINDING_MISMATCH`, `TOKEN_REPLAYED` or
`INTENT_INVALID`.

## Observability

- Worker: one JSON line per decision, `provider_failover.token_issued`
  (info), `provider_failover.token_denied` (warn, with `code`) or
  `provider_failover.signing_unavailable` (error). Lines carry the subject,
  `jti`, `kid` and binding, never the token.
- Signer: `onEvent` receives `provider_failover.authorised` and
  `provider_failover.denied`, and `createFailoverMetrics()` counts
  authorisations and denials by code. Alert on `TOKEN_REPLAYED` and
  `TOKEN_BAD_SIGNATURE`: both mean someone is holding a token they should not
  have.

## Configuration and key rotation

| Where | Variable |
| --- | --- |
| Worker | `PROVIDER_FAILOVER_TOKEN_PRIVATE_KEY` (base64 PKCS#8 Ed25519), `PROVIDER_FAILOVER_TOKEN_KEY_ID`, optional `PROVIDER_FAILOVER_TOKEN_TTL_SECONDS` (capped at 120) |
| Signer | Public keys by kid, passed to `importFailoverPublicKeys({ kid: base64Spki })` |

To rotate the key:

1. Add the new public key to the signer's ring.
2. Switch the worker to the new private key and kid.
3. After 120 s, once every old token has expired, remove the old public key.

## Tests

```sh
make test-provider-failover
```
