//! Payout queue admission and ordering rules (#1790).
//!
//! One definition of when a payout may enter the batch payout queue, and in
//! what order queued payouts run. The crate is `no_std` with no dependencies,
//! so Soroban contracts can link it directly. The backend's TypeScript
//! webhook (`backend/src/webhooks/payout_queue.ts`) cannot, so it implements
//! the same rules and both sides run the shared cases in `vectors.txt`; a rule
//! change that lands on one side only fails a test.
//!
//! Times are unix seconds. Amounts are in the asset's smallest unit.

#![cfg_attr(not(test), no_std)]

use core::cmp::Ordering;

/// A payout older than this (by `created_at`) is stale and is not queued.
pub const MAX_PAYOUT_AGE_SECONDS: u64 = 24 * 60 * 60;
/// A payout may not be scheduled further ahead than this.
pub const MAX_FUTURE_SCHEDULE_SECONDS: u64 = 7 * 24 * 60 * 60;
/// Allowed disagreement between the producer's clock and ours.
pub const CLOCK_SKEW_TOLERANCE_SECONDS: u64 = 5 * 60;
/// Longest id, batch id or recipient id, in bytes.
pub const MAX_ID_BYTES: usize = 128;

/// A payout as the queue sees it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Payout<'a> {
    pub id: &'a str,
    pub batch_id: &'a str,
    pub recipient_id: &'a str,
    pub created_at: u64,
    pub scheduled_for: u64,
    pub amount: i128,
}

/// Every reason a payout was refused, as a bit set. Checks never stop at the
/// first failure, so the caller sees all of them.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Rejections(u16);

impl Rejections {
    pub const INVALID_ID: Rejections = Rejections(1 << 0);
    pub const INVALID_BATCH_ID: Rejections = Rejections(1 << 1);
    pub const INVALID_RECIPIENT: Rejections = Rejections(1 << 2);
    pub const INVALID_AMOUNT: Rejections = Rejections(1 << 3);
    pub const CREATED_IN_FUTURE: Rejections = Rejections(1 << 4);
    pub const TOO_OLD: Rejections = Rejections(1 << 5);
    pub const SCHEDULED_IN_PAST: Rejections = Rejections(1 << 6);
    pub const SCHEDULED_TOO_FAR: Rejections = Rejections(1 << 7);

    /// Stable names, in bit order. The TypeScript side uses the same strings.
    pub const NAMES: [(Rejections, &'static str); 8] = [
        (Self::INVALID_ID, "invalid_id"),
        (Self::INVALID_BATCH_ID, "invalid_batch_id"),
        (Self::INVALID_RECIPIENT, "invalid_recipient"),
        (Self::INVALID_AMOUNT, "invalid_amount"),
        (Self::CREATED_IN_FUTURE, "created_in_future"),
        (Self::TOO_OLD, "too_old"),
        (Self::SCHEDULED_IN_PAST, "scheduled_in_past"),
        (Self::SCHEDULED_TOO_FAR, "scheduled_too_far"),
    ];

    pub const fn empty() -> Self {
        Rejections(0)
    }

    pub const fn bits(self) -> u16 {
        self.0
    }

    pub const fn is_empty(self) -> bool {
        self.0 == 0
    }

    pub const fn contains(self, other: Rejections) -> bool {
        self.0 & other.0 == other.0
    }

    fn insert(&mut self, other: Rejections) {
        self.0 |= other.0;
    }

    /// The names of the reasons present, in bit order.
    pub fn names(self) -> impl Iterator<Item = &'static str> {
        Self::NAMES
            .into_iter()
            .filter(move |(flag, _)| self.contains(*flag))
            .map(|(_, name)| name)
    }
}

fn valid_id(id: &str) -> bool {
    !id.trim().is_empty() && id.len() <= MAX_ID_BYTES
}

/// Checks a payout against every admission rule at time `now`.
pub fn check(p: &Payout<'_>, now: u64) -> Rejections {
    let mut r = Rejections::empty();
    if !valid_id(p.id) {
        r.insert(Rejections::INVALID_ID);
    }
    if !valid_id(p.batch_id) {
        r.insert(Rejections::INVALID_BATCH_ID);
    }
    if !valid_id(p.recipient_id) {
        r.insert(Rejections::INVALID_RECIPIENT);
    }
    if p.amount <= 0 {
        r.insert(Rejections::INVALID_AMOUNT);
    }
    // A creation time in the future would otherwise dodge the age limit.
    if p.created_at > now.saturating_add(CLOCK_SKEW_TOLERANCE_SECONDS) {
        r.insert(Rejections::CREATED_IN_FUTURE);
    }
    if now.saturating_sub(p.created_at) > MAX_PAYOUT_AGE_SECONDS {
        r.insert(Rejections::TOO_OLD);
    }
    if p.scheduled_for.saturating_add(CLOCK_SKEW_TOLERANCE_SECONDS) < now {
        r.insert(Rejections::SCHEDULED_IN_PAST);
    }
    if p.scheduled_for > now.saturating_add(MAX_FUTURE_SCHEDULE_SECONDS) {
        r.insert(Rejections::SCHEDULED_TOO_FAR);
    }
    r
}

/// Whether an admitted payout is due to run at `now`.
pub fn is_due(p: &Payout<'_>, now: u64) -> bool {
    check(p, now).is_empty() && p.scheduled_for <= now
}

/// Queue order: earliest schedule first, then earliest creation, then id, so
/// every replica drains the queue in the same order.
pub fn queue_order(a: &Payout<'_>, b: &Payout<'_>) -> Ordering {
    a.scheduled_for
        .cmp(&b.scheduled_for)
        .then(a.created_at.cmp(&b.created_at))
        .then(a.id.as_bytes().cmp(b.id.as_bytes()))
#![no_std]
#![forbid(unsafe_code)]

//! Shared `#![no_std]` payout queue primitives for AgenticPay batch payouts.
//!
//! This crate folds payout validation, lifecycle state transitions, staleness
//! enforcement, and deterministic batch summary folding into one dependency-free
//! module usable from Soroban/WASM contracts and mirrored by backend webhooks
//! (`backend/src/webhooks/payout_queue.ts`).

/// Maximum allowed age for a queued payout before it is considered stale (24 hours).
pub const MAX_PAYOUT_AGE_SECONDS: u64 = 24 * 60 * 60;

/// Maximum allowed future schedule horizon (7 days).
pub const MAX_FUTURE_SCHEDULE_SECONDS: u64 = 7 * 24 * 60 * 60;

/// Clock skew tolerance for past scheduled timestamps (5 minutes).
pub const CLOCK_SKEW_TOLERANCE_SECONDS: u64 = 300;

/// Default maximum number of entries in a fixed-capacity stack queue.
pub const DEFAULT_QUEUE_CAPACITY: usize = 64;

/// Lifecycle state for a single payout entry.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PayoutStatus {
    Queued,
    Processing,
    Settled,
    Failed,
    Expired,
    Cancelled,
}

impl PayoutStatus {
    /// Returns `true` when the payout is in a terminal state and cannot transition further.
    #[inline]
    pub const fn is_terminal(self) -> bool {
        matches!(
            self,
            Self::Settled | Self::Failed | Self::Expired | Self::Cancelled
        )
    }

    /// Explicit transition guard matching the backend webhook state machine.
    #[inline]
    pub const fn can_transition_to(self, next: Self) -> bool {
        matches!(
            (self, next),
            (Self::Queued, Self::Processing)
                | (Self::Queued, Self::Expired)
                | (Self::Queued, Self::Cancelled)
                | (Self::Processing, Self::Settled)
                | (Self::Processing, Self::Failed)
        )
    }
}

/// Deterministic error codes for payout queue operations.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PayoutQueueError {
    EmptyId,
    EmptyBatchId,
    EmptyRecipientId,
    NonPositiveAmount,
    StalePayout,
    ScheduledInPast,
    ScheduledTooFarInFuture,
    DuplicatePayoutId,
    QueueFull,
    PayoutNotFound,
    InvalidStatusTransition {
        from: PayoutStatus,
        to: PayoutStatus,
    },
    AmountOverflow,
}

/// Validation policy parameters for payout staleness and scheduling.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PayoutPolicy {
    pub max_payout_age_seconds: u64,
    pub max_future_schedule_seconds: u64,
    pub clock_skew_tolerance_seconds: u64,
}

impl PayoutPolicy {
    /// Canonical production defaults shared with `backend/src/webhooks/payout_queue.ts`.
    pub const fn standard() -> Self {
        Self {
            max_payout_age_seconds: MAX_PAYOUT_AGE_SECONDS,
            max_future_schedule_seconds: MAX_FUTURE_SCHEDULE_SECONDS,
            clock_skew_tolerance_seconds: CLOCK_SKEW_TOLERANCE_SECONDS,
        }
    }

    /// Returns `true` when `now - created_at` strictly exceeds `max_payout_age_seconds`.
    #[inline]
    pub const fn is_stale(&self, created_at: u64, now: u64) -> bool {
        now.saturating_sub(created_at) > self.max_payout_age_seconds
    }

    /// Returns `true` when `scheduled_for` is earlier than `now - clock_skew_tolerance_seconds`.
    #[inline]
    pub const fn is_scheduled_in_past(&self, scheduled_for: u64, now: u64) -> bool {
        scheduled_for < now.saturating_sub(self.clock_skew_tolerance_seconds)
    }

    /// Returns `true` when `scheduled_for` exceeds `now + max_future_schedule_seconds`.
    #[inline]
    pub const fn is_scheduled_too_far(&self, scheduled_for: u64, now: u64) -> bool {
        scheduled_for > now.saturating_add(self.max_future_schedule_seconds)
    }

    /// Returns `true` when a queued payout is due for execution at `now`.
    #[inline]
    pub const fn is_ready_for_execution(&self, entry: &PayoutEntry<'_>, now: u64) -> bool {
        matches!(entry.status, PayoutStatus::Queued)
            && !self.is_stale(entry.created_at, now)
            && entry.scheduled_for <= now
    }

    /// Validates all structural, age, and schedule invariants for an incoming payout.
    pub fn validate_entry(&self, entry: &PayoutEntry<'_>, now: u64) -> Result<(), PayoutQueueError> {
        if is_blank(entry.id) {
            return Err(PayoutQueueError::EmptyId);
        }
        if is_blank(entry.batch_id) {
            return Err(PayoutQueueError::EmptyBatchId);
        }
        if is_blank(entry.recipient_id) {
            return Err(PayoutQueueError::EmptyRecipientId);
        }
        if entry.amount == 0 {
            return Err(PayoutQueueError::NonPositiveAmount);
        }
        if self.is_stale(entry.created_at, now) {
            return Err(PayoutQueueError::StalePayout);
        }
        if self.is_scheduled_in_past(entry.scheduled_for, now) {
            return Err(PayoutQueueError::ScheduledInPast);
        }
        if self.is_scheduled_too_far(entry.scheduled_for, now) {
            return Err(PayoutQueueError::ScheduledTooFarInFuture);
        }
        Ok(())
    }
}

impl Default for PayoutPolicy {
    fn default() -> Self {
        Self::standard()
    }
}

/// Borrowed payout entry suitable for zero-allocation `#![no_std]` queues.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PayoutEntry<'a> {
    pub id: &'a str,
    pub batch_id: &'a str,
    pub recipient_id: &'a str,
    pub amount: u128,
    pub created_at: u64,
    pub scheduled_for: u64,
    pub status: PayoutStatus,
}

impl<'a> PayoutEntry<'a> {
    /// Creates a new entry in the initial `Queued` state.
    pub const fn new_queued(
        id: &'a str,
        batch_id: &'a str,
        recipient_id: &'a str,
        amount: u128,
        created_at: u64,
        scheduled_for: u64,
    ) -> Self {
        Self {
            id,
            batch_id,
            recipient_id,
            amount,
            created_at,
            scheduled_for,
            status: PayoutStatus::Queued,
        }
    }
}

/// Folded aggregate metrics across all entries in a payout queue.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct QueueFoldSummary {
    pub total_count: usize,
    pub queued_count: usize,
    pub processing_count: usize,
    pub settled_count: usize,
    pub failed_count: usize,
    pub expired_count: usize,
    pub cancelled_count: usize,
    pub ready_count: usize,
    pub stale_queued_count: usize,
    pub total_amount: u128,
    pub queued_amount: u128,
    pub settled_amount: u128,
}

/// Folds a slice of payout entries into a deterministic `QueueFoldSummary`
/// using checked `u128` addition to guarantee overflow safety.
pub fn fold_payout_slice(
    entries: &[PayoutEntry<'_>],
    policy: &PayoutPolicy,
    now: u64,
) -> Result<QueueFoldSummary, PayoutQueueError> {
    let mut summary = QueueFoldSummary::default();
    for entry in entries {
        fold_one(&mut summary, entry, policy, now)?;
    }
    Ok(summary)
}

fn fold_one(
    summary: &mut QueueFoldSummary,
    entry: &PayoutEntry<'_>,
    policy: &PayoutPolicy,
    now: u64,
) -> Result<(), PayoutQueueError> {
    summary.total_count += 1;
    summary.total_amount = summary
        .total_amount
        .checked_add(entry.amount)
        .ok_or(PayoutQueueError::AmountOverflow)?;

    match entry.status {
        PayoutStatus::Queued => {
            summary.queued_count += 1;
            summary.queued_amount = summary
                .queued_amount
                .checked_add(entry.amount)
                .ok_or(PayoutQueueError::AmountOverflow)?;
            if policy.is_stale(entry.created_at, now) {
                summary.stale_queued_count += 1;
            } else if entry.scheduled_for <= now {
                summary.ready_count += 1;
            }
        }
        PayoutStatus::Processing => {
            summary.processing_count += 1;
        }
        PayoutStatus::Settled => {
            summary.settled_count += 1;
            summary.settled_amount = summary
                .settled_amount
                .checked_add(entry.amount)
                .ok_or(PayoutQueueError::AmountOverflow)?;
        }
        PayoutStatus::Failed => {
            summary.failed_count += 1;
        }
        PayoutStatus::Expired => {
            summary.expired_count += 1;
        }
        PayoutStatus::Cancelled => {
            summary.cancelled_count += 1;
        }
    }

    Ok(())
}

/// Fixed-capacity `#![no_std]` payout queue without heap allocation.
#[derive(Debug, Clone)]
pub struct PayoutQueue<'a, const N: usize = DEFAULT_QUEUE_CAPACITY> {
    policy: PayoutPolicy,
    slots: [Option<PayoutEntry<'a>>; N],
    len: usize,
}

impl<'a, const N: usize> PayoutQueue<'a, N> {
    /// Creates an empty queue with the canonical `PayoutPolicy::standard()`.
    pub const fn new() -> Self {
        Self::with_policy(PayoutPolicy::standard())
    }

    /// Creates an empty queue with an explicit policy.
    pub const fn with_policy(policy: PayoutPolicy) -> Self {
        Self {
            policy,
            slots: [None; N],
            len: 0,
        }
    }

    /// Returns the active validation policy.
    #[inline]
    pub const fn policy(&self) -> PayoutPolicy {
        self.policy
    }

    /// Returns the number of stored entries.
    #[inline]
    pub const fn len(&self) -> usize {
        self.len
    }

    /// Returns `true` if no entries are stored.
    #[inline]
    pub const fn is_empty(&self) -> bool {
        self.len == 0
    }

    /// Returns `true` when the queue has reached its fixed capacity `N`.
    #[inline]
    pub const fn is_full(&self) -> bool {
        self.len == N
    }

    /// Looks up an entry by payout ID.
    pub fn get(&self, payout_id: &str) -> Option<&PayoutEntry<'a>> {
        let mut idx = 0;
        while idx < self.len {
            if let Some(entry) = self.slots[idx].as_ref() {
                if entry.id == payout_id {
                    return Some(entry);
                }
            }
            idx += 1;
        }
        None
    }

    /// Validates and enqueues a new payout in the `Queued` state.
    pub fn enqueue(
        &mut self,
        mut entry: PayoutEntry<'a>,
        now: u64,
    ) -> Result<(), PayoutQueueError> {
        if self.len >= N {
            return Err(PayoutQueueError::QueueFull);
        }
        entry.status = PayoutStatus::Queued;
        self.policy.validate_entry(&entry, now)?;

        if self.get(entry.id).is_some() {
            return Err(PayoutQueueError::DuplicatePayoutId);
        }

        self.slots[self.len] = Some(entry);
        self.len += 1;
        Ok(())
    }

    /// Transitions an existing payout to `next_status` if allowed by the state machine.
    pub fn transition_status(
        &mut self,
        payout_id: &str,
        next_status: PayoutStatus,
    ) -> Result<PayoutStatus, PayoutQueueError> {
        let mut idx = 0;
        while idx < self.len {
            if let Some(entry) = self.slots[idx].as_mut() {
                if entry.id == payout_id {
                    let prev = entry.status;
                    if !prev.can_transition_to(next_status) {
                        return Err(PayoutQueueError::InvalidStatusTransition {
                            from: prev,
                            to: next_status,
                        });
                    }
                    entry.status = next_status;
                    return Ok(prev);
                }
            }
            idx += 1;
        }
        Err(PayoutQueueError::PayoutNotFound)
    }

    /// Transitions every `Queued` entry that has become stale at `now` into `Expired`.
    /// Returns the number of entries expired.
    pub fn expire_stale(&mut self, now: u64) -> usize {
        let mut expired = 0;
        let mut idx = 0;
        while idx < self.len {
            if let Some(entry) = self.slots[idx].as_mut() {
                if entry.status == PayoutStatus::Queued
                    && self.policy.is_stale(entry.created_at, now)
                {
                    entry.status = PayoutStatus::Expired;
                    expired += 1;
                }
            }
            idx += 1;
        }
        expired
    }

    /// Transitions up to `out.len()` ready `Queued` payouts into `Processing`
    /// and writes their IDs into `out`. Returns the count of claimed payouts.
    pub fn claim_ready<'b>(&mut self, now: u64, out: &'b mut [&'a str]) -> usize {
        let mut claimed = 0;
        let mut idx = 0;
        while idx < self.len && claimed < out.len() {
            if let Some(entry) = self.slots[idx].as_mut() {
                if self.policy.is_ready_for_execution(entry, now) {
                    entry.status = PayoutStatus::Processing;
                    out[claimed] = entry.id;
                    claimed += 1;
                }
            }
            idx += 1;
        }
        claimed
    }

    /// Folds the entire queue into a deterministic `QueueFoldSummary`.
    pub fn fold_summary(&self, now: u64) -> Result<QueueFoldSummary, PayoutQueueError> {
        let mut summary = QueueFoldSummary::default();
        let mut idx = 0;
        while idx < self.len {
            if let Some(entry) = self.slots[idx].as_ref() {
                fold_one(&mut summary, entry, &self.policy, now)?;
            }
            idx += 1;
        }
        Ok(summary)
    }
}

impl<'a, const N: usize> Default for PayoutQueue<'a, N> {
    fn default() -> Self {
        Self::new()
    }
}

#[inline]
fn is_blank(value: &str) -> bool {
    value.bytes().all(|b| matches!(b, b' ' | b'\t' | b'\r' | b'\n'))
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: u64 = 1_800_000_000;

    fn payout() -> Payout<'static> {
        Payout {
            id: "payout-1",
            batch_id: "batch-1",
            recipient_id: "recipient-1",
            created_at: NOW - 60,
            scheduled_for: NOW + 3_600,
            amount: 1_000,
        }
    }

    #[test]
    fn a_fresh_well_formed_payout_is_admitted() {
        assert!(check(&payout(), NOW).is_empty());
    }

    #[test]
    fn limits_are_inclusive_at_the_edge() {
        let mut p = payout();
        p.created_at = NOW - MAX_PAYOUT_AGE_SECONDS;
        p.scheduled_for = NOW + MAX_FUTURE_SCHEDULE_SECONDS;
        assert!(check(&p, NOW).is_empty());
        p.created_at -= 1;
        p.scheduled_for += 1;
        assert_eq!(
            check(&p, NOW),
            Rejections(Rejections::TOO_OLD.bits() | Rejections::SCHEDULED_TOO_FAR.bits())
        );
    }

    #[test]
    fn every_failure_is_reported() {
        let p = Payout {
            id: " ",
            batch_id: "",
            recipient_id: "",
            created_at: NOW + CLOCK_SKEW_TOLERANCE_SECONDS + 1,
            scheduled_for: 0,
            amount: 0,
        };
        let names: Vec<_> = check(&p, NOW).names().collect();
        assert_eq!(
            names,
            [
                "invalid_id",
                "invalid_batch_id",
                "invalid_recipient",
                "invalid_amount",
                "created_in_future",
                "scheduled_in_past"
            ]
        );
    }

    #[test]
    fn extreme_times_do_not_overflow() {
        let mut p = payout();
        p.created_at = u64::MAX;
        p.scheduled_for = u64::MAX;
        let r = check(&p, u64::MAX);
        assert!(r.is_empty(), "{:?}", r.names().collect::<Vec<_>>());
        assert!(check(&payout(), 0).contains(Rejections::CREATED_IN_FUTURE));
    }

    #[test]
    fn ids_are_capped_in_bytes() {
        let long = "x".repeat(MAX_ID_BYTES + 1);
        let max = "x".repeat(MAX_ID_BYTES);
        let p = Payout {
            id: &max,
            ..payout()
        };
        assert!(check(&p, NOW).is_empty());
        let p = Payout {
            id: &long,
            batch_id: &long,
            recipient_id: &long,
            ..payout()
        };
        let names: Vec<_> = check(&p, NOW).names().collect();
        assert_eq!(
            names,
            ["invalid_id", "invalid_batch_id", "invalid_recipient"]
    const BASE_NOW: u64 = 1_750_000_000;

    fn sample_entry<'a>(id: &'a str, amount: u128, created_at: u64, scheduled_for: u64) -> PayoutEntry<'a> {
        PayoutEntry::new_queued(id, "batch_001", "recipient_stellar_1", amount, created_at, scheduled_for)
    }

    #[test]
    fn enqueue_and_fold_happy_path() {
        let mut queue: PayoutQueue<'_, 8> = PayoutQueue::new();
        queue
            .enqueue(sample_entry("pay_1", 1_000, BASE_NOW - 60, BASE_NOW), BASE_NOW)
            .expect("valid ready payout");
        queue
            .enqueue(sample_entry("pay_2", 2_500, BASE_NOW - 30, BASE_NOW + 600), BASE_NOW)
            .expect("valid future payout");

        assert_eq!(queue.len(), 2);
        let summary = queue.fold_summary(BASE_NOW).expect("fold succeeds");
        assert_eq!(summary.total_count, 2);
        assert_eq!(summary.queued_count, 2);
        assert_eq!(summary.ready_count, 1);
        assert_eq!(summary.stale_queued_count, 0);
        assert_eq!(summary.total_amount, 3_500);
        assert_eq!(summary.queued_amount, 3_500);
        assert_eq!(summary.settled_amount, 0);
    }

    #[test]
    fn rejects_invalid_fields_and_boundaries() {
        let mut queue: PayoutQueue<'_, 4> = PayoutQueue::new();

        assert_eq!(
            queue.enqueue(PayoutEntry::new_queued("   ", "b", "r", 10, BASE_NOW, BASE_NOW), BASE_NOW),
            Err(PayoutQueueError::EmptyId)
        );
        assert_eq!(
            queue.enqueue(PayoutEntry::new_queued("p1", "", "r", 10, BASE_NOW, BASE_NOW), BASE_NOW),
            Err(PayoutQueueError::EmptyBatchId)
        );
        assert_eq!(
            queue.enqueue(PayoutEntry::new_queued("p1", "b", "\t", 10, BASE_NOW, BASE_NOW), BASE_NOW),
            Err(PayoutQueueError::EmptyRecipientId)
        );
        assert_eq!(
            queue.enqueue(sample_entry("p1", 0, BASE_NOW, BASE_NOW), BASE_NOW),
            Err(PayoutQueueError::NonPositiveAmount)
        );

        // Exact 24h age is allowed; 24h + 1s is rejected
        assert!(queue
            .enqueue(
                sample_entry("p_edge_age", 100, BASE_NOW - MAX_PAYOUT_AGE_SECONDS, BASE_NOW),
                BASE_NOW
            )
            .is_ok());
        assert_eq!(
            queue.enqueue(
                sample_entry("p_stale", 100, BASE_NOW - MAX_PAYOUT_AGE_SECONDS - 1, BASE_NOW),
                BASE_NOW
            ),
            Err(PayoutQueueError::StalePayout)
        );

        // Exact 5m clock skew is allowed; 5m + 1s in the past is rejected
        assert!(queue
            .enqueue(
                sample_entry("p_edge_skew", 100, BASE_NOW, BASE_NOW - CLOCK_SKEW_TOLERANCE_SECONDS),
                BASE_NOW
            )
            .is_ok());
        assert_eq!(
            queue.enqueue(
                sample_entry("p_past", 100, BASE_NOW, BASE_NOW - CLOCK_SKEW_TOLERANCE_SECONDS - 1),
                BASE_NOW
            ),
            Err(PayoutQueueError::ScheduledInPast)
        );

        // Exact 7d future is allowed; 7d + 1s is rejected
        assert!(queue
            .enqueue(
                sample_entry("p_edge_future", 100, BASE_NOW, BASE_NOW + MAX_FUTURE_SCHEDULE_SECONDS),
                BASE_NOW
            )
            .is_ok());
        assert_eq!(
            queue.enqueue(
                sample_entry("p_far_future", 100, BASE_NOW, BASE_NOW + MAX_FUTURE_SCHEDULE_SECONDS + 1),
                BASE_NOW
            ),
            Err(PayoutQueueError::ScheduledTooFarInFuture)
        );
    }

    #[test]
    fn due_only_once_scheduled_and_admitted() {
        let p = payout();
        assert!(!is_due(&p, NOW));
        assert!(is_due(&p, p.scheduled_for));
        let mut bad = p;
        bad.amount = -1;
        assert!(!is_due(&bad, p.scheduled_for));
    }

    #[test]
    fn queue_order_is_total_and_deterministic() {
        let a = Payout {
            scheduled_for: 10,
            created_at: 5,
            id: "b",
            ..payout()
        };
        let b = Payout {
            scheduled_for: 10,
            created_at: 5,
            id: "a",
            ..payout()
        };
        let c = Payout {
            scheduled_for: 10,
            created_at: 4,
            id: "z",
            ..payout()
        };
        let d = Payout {
            scheduled_for: 9,
            created_at: 9,
            id: "y",
            ..payout()
        };
        let mut q = [a, b, c, d];
        q.sort_by(queue_order);
        let ids: Vec<_> = q.iter().map(|p| p.id).collect();
        assert_eq!(ids, ["y", "z", "a", "b"]);
    }

    /// The cases both this crate and the backend webhook must agree on.
    #[test]
    fn shared_vectors() {
        let mut cases = 0;
        for line in include_str!("../vectors.txt").lines() {
            let line = line.trim();
            if line.is_empty() || line.starts_with('#') {
                continue;
            }
            let f: Vec<&str> = line.split('|').map(str::trim).collect();
            assert_eq!(f.len(), 9, "bad vector line: {line}");
            let text = |s: &'static str| match s {
                "<empty>" => "",
                "<blank>" => "   ",
                other => other,
            };
            let p = Payout {
                id: text(f[2]),
                batch_id: text(f[3]),
                recipient_id: text(f[4]),
                created_at: f[5].parse().unwrap(),
                scheduled_for: f[6].parse().unwrap(),
                amount: f[7].parse().unwrap(),
            };
            let now: u64 = f[1].parse().unwrap();
            let got: Vec<_> = check(&p, now).names().collect();
            let want: Vec<&str> = if f[8] == "ok" {
                vec![]
            } else {
                f[8].split(',').map(str::trim).collect()
            };
            assert_eq!(got, want, "vector {}", f[0]);
            cases += 1;
        }
        assert!(cases >= 10, "only {cases} vectors");
    fn enforces_duplicate_and_capacity_limits() {
        let mut queue: PayoutQueue<'_, 2> = PayoutQueue::new();
        queue
            .enqueue(sample_entry("pay_1", 100, BASE_NOW, BASE_NOW), BASE_NOW)
            .unwrap();
        assert_eq!(
            queue.enqueue(sample_entry("pay_1", 200, BASE_NOW, BASE_NOW), BASE_NOW),
            Err(PayoutQueueError::DuplicatePayoutId)
        );
        queue
            .enqueue(sample_entry("pay_2", 200, BASE_NOW, BASE_NOW), BASE_NOW)
            .unwrap();
        assert!(queue.is_full());
        assert_eq!(
            queue.enqueue(sample_entry("pay_3", 300, BASE_NOW, BASE_NOW), BASE_NOW),
            Err(PayoutQueueError::QueueFull)
        );
    }

    #[test]
    fn enforces_state_machine_and_claim_expire_flows() {
        let mut queue: PayoutQueue<'_, 4> = PayoutQueue::new();
        queue
            .enqueue(sample_entry("pay_ready", 500, BASE_NOW - 10, BASE_NOW), BASE_NOW)
            .unwrap();
        queue
            .enqueue(sample_entry("pay_later", 700, BASE_NOW - 10, BASE_NOW + 3600), BASE_NOW)
            .unwrap();

        let mut claimed = [""; 4];
        let n = queue.claim_ready(BASE_NOW, &mut claimed);
        assert_eq!(n, 1);
        assert_eq!(claimed[0], "pay_ready");
        assert_eq!(queue.get("pay_ready").unwrap().status, PayoutStatus::Processing);

        // Cannot jump directly from Queued to Settled
        assert_eq!(
            queue.transition_status("pay_later", PayoutStatus::Settled),
            Err(PayoutQueueError::InvalidStatusTransition {
                from: PayoutStatus::Queued,
                to: PayoutStatus::Settled,
            })
        );

        // Processing -> Settled succeeds, then terminal state rejects further transitions
        assert_eq!(
            queue.transition_status("pay_ready", PayoutStatus::Settled),
            Ok(PayoutStatus::Processing)
        );
        assert!(PayoutStatus::Settled.is_terminal());
        assert_eq!(
            queue.transition_status("pay_ready", PayoutStatus::Failed),
            Err(PayoutQueueError::InvalidStatusTransition {
                from: PayoutStatus::Settled,
                to: PayoutStatus::Failed,
            })
        );

        // Advance clock past 24h so pay_later expires
        let future_now = BASE_NOW + MAX_PAYOUT_AGE_SECONDS + 100;
        let expired = queue.expire_stale(future_now);
        assert_eq!(expired, 1);
        assert_eq!(queue.get("pay_later").unwrap().status, PayoutStatus::Expired);

        let summary = queue.fold_summary(future_now).unwrap();
        assert_eq!(summary.settled_count, 1);
        assert_eq!(summary.settled_amount, 500);
        assert_eq!(summary.expired_count, 1);
        assert_eq!(summary.queued_count, 0);
    }

    #[test]
    fn fold_detects_u128_overflow() {
        let entries = [
            sample_entry("p1", u128::MAX, BASE_NOW, BASE_NOW),
            sample_entry("p2", 1, BASE_NOW, BASE_NOW),
        ];
        let policy = PayoutPolicy::standard();
        assert_eq!(
            fold_payout_slice(&entries, &policy, BASE_NOW),
            Err(PayoutQueueError::AmountOverflow)
        );
    }
}
