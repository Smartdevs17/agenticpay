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
    }
}
