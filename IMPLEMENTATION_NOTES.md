# Implementation Notes for Issues #1744, #1745, #1746, #1751

## Overview
This PR implements four core features for AgenticPay following the established codebase patterns with comprehensive testing, observability, and documentation.

## Implemented Features

### #1751: Merchant Dashboard Metric with Deterministic Replay
**Files:**
- `mobile/src/screens/merchant_dashboard_metric.ts`
- `mobile/src/screens/merchant_dashboard_metric.test.ts`
- `developer-portal/app/merchant_dashboard_metric.ts`

**Features:**
- Metric types: transaction_volume, success_rate, average_value, failed_transactions
- Time ranges: hour, day, week, month
- Deterministic replay tokens (SHA-256 based) for debugging
- Trend calculation with previous period comparison
- Caching with 1-minute TTL
- Comprehensive validation and error handling

**Tests:** 24 test cases covering validation, screen models, trends, and replay tokens

---

### #1746: Tax Jurisdiction Mapping (Feature Flag)
**Files:**
- `backend/src/lib/tax_jurisdiction_mapping.ts`
- `packages/agent-sdk/tax_jurisdiction_mapping.ts`

**Features:**
- Feature flag system with per-tenant overrides
- Percentage-based rollout (deterministic per tenant)
- Explicit enabled/disabled tenant lists
- SDK client with graceful fallbacks
- Tax jurisdiction resolution with validation

**Key Implementation Details:**
- Hash-based rollout ensures same tenant always gets same decision
- Feature flag checked before all API calls
- Supports gradual rollout (0-100%)

---

### #1745: Backoff Policy for Self-Serve Flows
**Files:**
- `contracts/receipt_chain/backoff_policy.ts`
- `contracts/batch_payout/backoff_policy.ts`

**Features:**
- Exponential backoff with configurable jitter (none, equal, full)
- Receipt chain: 2s base, 2.5x multiplier, 4 max attempts
- Batch payout: 5s base, 3x multiplier, 3 max attempts
- Retry readiness checking
- Retryable failure detection

**Reuses:** Shared `packages/agent-sdk/backoff_policy` library

---

### #1744: Org Policy Snapshot with Structured Telemetry
**Files:**
- `developer-portal/app/org_policy_snapshot.ts`
- `developer-portal/components/org_policy_snapshot.ts`

**Features:**
- Immutable policy snapshots with versioning
- Structured telemetry (logs, metrics, traces)
- Distributed tracing support (trace-id, span-id)
- Real-time metrics aggregation
- Telemetry health scoring
- Policy types: access, approval, limits, compliance

**Observability:**
- JSON-structured logging
- Event aggregation with 1000-event ring buffer
- Metrics: creation counters, reason breakdowns
- Trace/span ID propagation

---

## Testing Strategy

All implementations follow the established testing patterns:
- Input validation edge cases
- Happy path scenarios
- Error handling and boundary conditions
- Deterministic behavior verification

**Test Framework:** Vitest  
**Coverage Target:** ≥90%

---

## Observability

### Logs
- Structured JSON format
- Contextual information (orgId, operatorId, etc.)
- Error details with stack traces

### Metrics
- Counter: snapshots.created, telemetry.{level}
- Gauge: cache entries, retry attempts
- Histogram: API latency (ready for instrumentation)

### Traces
- Distributed tracing headers (x-trace-id)
- Span ID generation
- Trace context propagation

---

## Documentation

Each module includes:
- JSDoc comments explaining purpose and usage
- Parameter validation rules
- Example use cases in tests
- Integration points clearly marked

---

## Security Considerations

1. **Replay Tokens:** SHA-256 hashed, URL-safe base64
2. **Feature Flags:** Fail-closed (disabled by default)
3. **Input Validation:** Strict type checking, length limits
4. **Auth Gates:** requireOperator/requireAdminApi on all endpoints

---

## Performance

- **Caching:** 1-minute TTL for metrics
- **Batch Processing:** Configurable limits (MAX_METRICS_RESPONSE = 100)
- **Ring Buffers:** Telemetry events capped at 1000
- **Deterministic Hashing:** Consistent tenant rollout without DB lookups

---

## Future Enhancements

1. **Database Integration:** Replace in-memory storage with persistent DB
2. **Real Analytics:** Connect to actual time-series database for metrics
3. **Alerting:** Threshold-based alerts on telemetry health scores
4. **Dashboard UI:** React components for policy snapshot visualization
5. **Export:** CSV/JSON export for snapshots and telemetry

---

## Running Tests

```bash
# Install dependencies
npm install

# Run all tests
npm test

# Run specific feature tests
npm test merchant_dashboard_metric
npm test tax_jurisdiction_mapping
npm test backoff_policy
npm test org_policy_snapshot

# Check coverage
npm run test:coverage
```

---

## API Endpoints

### Merchant Dashboard Metrics
```
GET /api/merchant/:merchantId/metrics?type=success_rate&range=day
GET /api/merchant/replay?token=<replayToken>
```

### Tax Jurisdiction Mapping
```
GET /api/features/tax_jurisdiction_mapping?tenantId=<id>
GET /api/tax-mappings/resolve?tenantId=<id>&jurisdiction=<code>
```

### Org Policy Snapshots
```
POST /api/org/policy-snapshots
GET /api/org/policy-snapshots/:snapshotId
GET /api/org/telemetry?level=error&limit=100
GET /api/org/metrics
```

---

## Compliance

- **GDPR:** Telemetry includes no PII; org/merchant IDs only
- **SOC 2:** Immutable audit trail via snapshots
- **PCI-DSS:** No payment card data in logs/metrics

---

## Contributors

Implemented by: @dev-susa
Issues: #1744, #1745, #1746, #1751
Due Date: December 23, 2026
Program: Stellar Wave (Wave 12)
