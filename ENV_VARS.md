# Environment Variables

## Backend

| Variable             | Description                         | Default | Required |
| -------------------- | ----------------------------------- | ------- | -------- |
| PORT                 | Server port                         | 3001    | No       |
| CORS_ALLOWED_ORIGINS | Allowed origins for CORS            | \*      | No       |
| JOBS_ENABLED         | Enable/disable background jobs      | true    | No       |
| STELLAR_NETWORK      | Stellar network (testnet or public) | testnet | No       |
| OPENAI_API_KEY       | OpenAI API key for AI services      | -       | **Yes**  |
| AGENTICPAY_ALLOWED_SIGNATURE_ORIGINS | Allowed origins for EIP-712 signature verification | https://agenticpay.com,http://localhost:3000 | No |
| VAPID_PUBLIC_KEY     | VAPID public key for Web Push API   | auto-generated | No       |
| VAPID_PRIVATE_KEY    | VAPID private key for Web Push API  | auto-generated | No       |
| WS_ENABLED           | Enable/disable WebSocket support    | true    | No       |
| WS_PORT              | WebSocket port                      | 3001    | No       |
| PAYOUT_APPROVAL_THRESHOLD | Payouts at or above this amount require approval | 10000 | No |
| HIGH_VALUE_WITHDRAWAL_THRESHOLD | Withdrawals at or above this amount require a fresh requester signature (see docs/security/request-hardening.md) | 10000 | No |
| RECEIPT_DOWNLOAD_SECRET | HMAC key for signed receipt download links, min 32 chars. Required in production; other environments use a per-process secret | - | Prod |
| JWT_SECRET | HS256 signing secret for access tokens (min 32 chars). Required in production; dev/test fall back to a per-process random secret | - | Prod |
| JWT_SECRET_PREVIOUS | Previous signing secret, still accepted for verification during key rotation | - | No |
| JWT_ACCESS_TOKEN_TTL_SECONDS | Access token lifetime, clamped to 60–3600 | 900 | No |
| JWT_ISSUER / JWT_AUDIENCE | Expected `iss` / `aud` claims | agenticpay / agenticpay-api | No |
| PAYOUT_ANOMALY_DETECTION_ENABLED | Set to `false` to stop raising payout anomaly flags | true | No |
| PAYOUT_ANOMALY_SINGLE_THRESHOLD | A single payout at or above this amount is flagged | 50000 | No |
| PAYOUT_ANOMALY_VELOCITY_WINDOW_MS | Window for payout velocity rules | 3600000 | No |
| PAYOUT_ANOMALY_VELOCITY_MAX_COUNT | Payouts per merchant per window before flagging | 20 | No |
| PAYOUT_ANOMALY_VELOCITY_MAX_AMOUNT | Payout volume per merchant per window before flagging | 100000 | No |
| PAYOUT_ANOMALY_BASELINE_MULTIPLIER | Flag payouts this many times the merchant's rolling average | 5 | No |
| PAYOUT_ANOMALY_BASELINE_MIN_SAMPLES | Payouts needed before the baseline rule applies | 5 | No |
| PAYOUT_ANOMALY_BASELINE_SAMPLE_SIZE | Payouts kept per merchant for the rolling baseline | 50 | No |
| PAYOUT_BATCH_MAX_SIZE | Maximum payouts sent in one provider call | 100 | No |
| PAYOUT_PROVIDER_FEE_PER_CALL | Flat provider fee per call, used for the fees-saved estimate in batch reports | 0 | No |
| WOOCOMMERCE_STORE_URL | WooCommerce store base URL (e.g. `https://shop.example.com`) | - | No |
| WOOCOMMERCE_CONSUMER_KEY | WooCommerce REST API consumer key | - | No |
| WOOCOMMERCE_CONSUMER_SECRET | WooCommerce REST API consumer secret | - | No |
| WOOCOMMERCE_WEBHOOK_SECRET | Secret used to verify `X-WC-Webhook-Signature` | - | No |
| WEBHOOK_EGRESS_ALLOWED_HOSTS | Hosts webhook deliveries may be sent to. Exact hostnames or `*.suffix` wildcards, comma-separated. Empty denies every delivery (fail closed). Private, loopback and link-local addresses are always denied. See [WEBHOOK_VERIFICATION.md](./WEBHOOK_VERIFICATION.md#outbound-egress-policy) | - | **Yes** for webhooks |
| WEBHOOK_EGRESS_ALLOWED_PORTS | Ports webhook deliveries may use, comma-separated. Applies to HTTPS only | 443 | No |
| WEBHOOK_DISPATCH_MAX_CONCURRENT_SHARDS | Destination hosts whose webhook deliveries may drain at the same time (1 to 256). Each host gets one request at a time. See [WEBHOOK_RETRY_STRATEGY.md](./docs/WEBHOOK_RETRY_STRATEGY.md#domain-sharded-dispatch) | 8 | No |
| WEBHOOK_DISPATCH_MAX_BATCH_PER_SHARD | Deliveries one host drains per run before yielding its lane (1 to 1000) | 25 | No |
| SALESFORCE_INSTANCE_URL | Salesforce instance URL (e.g. `https://acme.my.salesforce.com`) | - | No |
| SALESFORCE_ACCESS_TOKEN | Salesforce OAuth access token | - | No |
| SALESFORCE_API_VERSION | Salesforce REST API version | 59.0 | No |
| SALESFORCE_INVOICE_STATUS | Salesforce Billing invoice status to write | Draft | No |
| SALESFORCE_ACCOUNT_EMAIL_FIELD | Optional Account field to store the customer email | - | No |
| XERO_ACCESS_TOKEN | Xero OAuth access token | - | No |
| XERO_TENANT_ID | Xero tenant id the tokens are scoped to | - | No |
| XERO_API_URL | Xero Accounting API base URL | https://api.xero.com/api.xro/2.0 | No |
| XERO_DEFAULT_ACCOUNT_CODE | Default account code for invoice lines | - | No |
| XERO_PAYMENT_ACCOUNT_CODE | Account code bank payments are posted to (required to record payments) | - | No |
| XERO_INVOICE_STATUS | Xero invoice status to write | AUTHORISED | No |
| QUICKBOOKS_ACCESS_TOKEN | QuickBooks Online OAuth access token | - | No |
| QUICKBOOKS_REALM_ID | QuickBooks company (realm) id | - | No |
| QUICKBOOKS_API_URL | QuickBooks Accounting API base URL | https://quickbooks.api.intuit.com/v3/company/:realmId | No |
| QUICKBOOKS_DEFAULT_ITEM_ID | Default QuickBooks item used on invoice lines | - | No |
| MERCHANT_ONBOARDING_ROUTING_KEYS | Every key still trusted to verify merchant onboarding routing tables, as `kid:base64secret` pairs (min 32-byte secrets). See [contracts/receipt_chain/merchant_onboarding/RUNBOOK.md](./contracts/receipt_chain/merchant_onboarding/RUNBOOK.md) | - | Prod |
| MERCHANT_ONBOARDING_ROUTING_ACTIVE_KID | Key new merchant onboarding routing tables are signed with; must be listed in MERCHANT_ONBOARDING_ROUTING_KEYS | - | Prod |
| MERCHANT_ONBOARDING_ROUTING_TABLE | JSON of the published, signed jurisdictional routing table merchant launches are routed against; a missing or unverifiable table fails closed with 503 | - | Prod |

## Frontend

| Variable                | Description          | Default                      |
| ----------------------- | -------------------- | ---------------------------- |
| NEXT_PUBLIC_API_URL     | Backend API base URL | http://localhost:3001/api/v1 |
| NEXT_PUBLIC_BACKEND_URL | Backend URL fallback | http://localhost:3001/api/v1 |
| NEXT_PUBLIC_WS_URL      | WebSocket URL        | http://localhost:3001        |
| NEXT_PUBLIC_WS_ENABLED  | Enable WebSocket     | true                         |
| CSP_REPORT_ONLY         | `true` sends the dashboard CSP as `Content-Security-Policy-Report-Only` (observe violations without blocking). See [frontend/README.md](./frontend/README.md#content-security-policy) | false (enforced) |
| CSP_REPORT_URI          | Where browsers send CSP violation reports. Defaults to Sentry's security endpoint derived from `NEXT_PUBLIC_SENTRY_DSN` | - |

## Cloudflare Worker

| Variable       | Description                                                                                              | Default | Required |
| -------------- | -------------------------------------------------------------------------------------------------------- | ------- | -------- |
| SOROBAN_RPC_URL | Soroban RPC endpoint. The 5-minute Worker cron sends `getHealth` to pre-warm the runtime-managed connection. | -       | No       |

## Environment Files

- `.env.example`
```
PORT=3001
CORS_ALLOWED_ORIGINS=http://localhost:3000
JOBS_ENABLED=true
STELLAR_NETWORK=testnet
SOROBAN_CONTRACT_ID=
SOROBAN_RPC_URL=
SOROBAN_BUILD_MANIFEST=contracts/build-manifest.json
CONTRACT_HASH_VERIFICATION=enforce
OPENAI_API_KEY=sk-your-openai-api-key
AGENTICPAY_ALLOWED_SIGNATURE_ORIGINS=https://agenticpay.com,http://localhost:3000
VAPID_PUBLIC_KEY=your-vapid-public-key
VAPID_PRIVATE_KEY=your-vapid-private-key
WS_ENABLED=true
```

- `.env.development` — local development
- `.env.staging` — staging environment
- `.env.production` — production environment

## Push Notification Setup

### Generating VAPID Keys

To generate VAPID keys for push notifications:

```bash
cd backend
npm run generate:vapid-keys
```

This will output both public and private keys. Add them to your `.env` file:

```
VAPID_PUBLIC_KEY=<key_from_output>
VAPID_PRIVATE_KEY=<key_from_output>
```

**Important**: Keep your VAPID private key secret and never commit it to version control.

See [PUSH_NOTIFICATIONS.md](./docs/PUSH_NOTIFICATIONS.md) for complete push notification setup guide.

## Notes

- Never commit `.env` files containing real secrets to version control
- Copy the appropriate file and rename to `.env` when running locally
- VAPID keys are required for push notification functionality
- WebSocket support is required for real-time notifications
