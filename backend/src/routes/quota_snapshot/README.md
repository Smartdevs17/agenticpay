# Quota snapshot

`GET /api/v1/quota/snapshot` (#1792) returns provider hourly, daily and burst quotas as one versioned document. If an individual provider cannot be read, it reports a partial snapshot rather than failing the whole request. It requires a service token (`x-service-token`) with scope `internal:quota-read`, and responses are sent with `Cache-Control: no-store`.

## Document (version 1)

`quota_snapshot.v1.json` is the reference example:

```json
{
  "version": 1,
  "generatedAt": "2026-12-19T10:00:00.000Z",
  "providers": [
    {
      "providerId": "stellar",
      "hourly": { "used": 420, "limit": 500, "remaining": 80, "resetsAt": "..." },
      "daily":  { "used": 5000, "limit": 10000, "remaining": 5000, "resetsAt": "..." },
      "burst":  { "remaining": 25, "limit": 25 },
      "status": "near_limit"
    }
  ]
}
```

- Providers are sorted by `providerId`.
- `remaining` is `limit - used`, floored at 0.
- `status` is `exhausted` when either window has nothing left, `near_limit` when either window is at 80% (`NEAR_LIMIT_RATIO`) or more, and `ok` otherwise.
- A window whose period has passed is reported as reset, the way `QuotaService` treats it on its next request. Taking a snapshot never changes the service.

## The typed boundary

- **Outgoing:** the route validates each snapshot against `QuotaSnapshotSchema` (`schema.ts`) before sending it. If a document breaks the contract, the route answers `500` and logs the schema issues instead of sending it. Exhausted providers are logged as warnings.
- **Partial availability:** if an individual provider cannot be read, the backend returns the available providers with `degraded: true` and a sorted `unavailableProviders` list. The route logs this condition. Failure to enumerate providers or an invalid snapshot still produces a logged `500`.
- **Incoming:** `developer-portal/app/quota_snapshot.ts` parses the response into a typed `QuotaSnapshot` and returns failures as values (`INVALID_RESPONSE`, `UNSUPPORTED_VERSION`, `UPSTREAM_ERROR`, `NETWORK_ERROR`). Callers can supply an explicit `fallbackSnapshot`; network errors, malformed responses, and upstream 5xx errors then return that snapshot with `stale: true`. Client errors, unsupported versions, and aborted requests remain failures. It drops unknown fields, so additive changes within version 1 don't break it. `toQuotaRows` orders providers by urgency for display.
- Both test suites parse `quota_snapshot.v1.json`, so a change on one side that the other can't read fails a test.

## Files

| File | Purpose |
| --- | --- |
| `backend/src/lib/quota_snapshot/schema.ts` | zod schema and types for version 1 |
| `backend/src/lib/quota_snapshot/snapshot.ts` | `buildQuotaSnapshot(source, now)`, a pure function over any `QuotaSnapshotSource` (`QuotaService` is one) |
| `router.ts` | `createQuotaSnapshotRouter({ source?, now?, auth? })` |

The route-level `schema.ts` and `snapshot.ts` re-export the shared library for compatibility.

## Tests

```bash
cd backend && npx vitest run src/routes/quota_snapshot
cd developer-portal && npx vitest run app/quota_snapshot.test.ts
```
