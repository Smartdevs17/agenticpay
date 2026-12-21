# Subscription Plan with Scheduled Retries (#1740)

Wires subscription plan renewal failures to bounded exponential/fixed retry
schedules across:

- `contracts/receipt_chain/subscription_plan.ts`: Extends the subscription plan
  module with `SubscriptionRetryPolicy`, `computeNextRetryDelaySeconds`,
  `scheduleSubscriptionRetry`, and `completeSubscriptionRetry`.
- `backend/prisma/subscription_plan/`: Prisma schema slice (`schema.prisma`),
  `SubscriptionPlanRetryStore`, and `SubscriptionPlanRetryScheduler` for
  querying due retries and persisting retry transitions.
