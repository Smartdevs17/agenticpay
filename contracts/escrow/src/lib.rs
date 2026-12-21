#![no_std]

//! Canonical `no_std` escrow state machine with explicit transition guards.
//!
//! This crate defines the single source of truth for escrow lifecycle states,
//! legal state transitions, quorum math, and guard preconditions shared in design
//! with `backend/src/services/escrow.ts`.
//!
//! Every function is pure, deterministic, and panic-free so it can be embedded
//! directly inside Soroban/WASM contracts or run in native unit tests without
//! external dependencies.

#[cfg(test)]
extern crate std;

/// Lifecycle state of an escrow record.
#[derive(Copy, Clone, Debug, Eq, PartialEq, Hash)]
pub enum EscrowState {
    /// Created and awaiting funding confirmation.
    Pending,
    /// Funded and active; eligible for direct release, dispute, or expiry.
    Funded,
    /// Frozen under active dispute resolution by the arbitrator set.
    Disputed,
    /// Terminal: funds released to the freelancer or split between parties.
    Released,
    /// Terminal: funds refunded in full to the client.
    Refunded,
    /// Terminal: deadline elapsed before settlement.
    Expired,
}

impl EscrowState {
    /// Returns `true` when no further state transitions are permitted.
    pub const fn is_terminal(self) -> bool {
        matches!(self, Self::Released | Self::Refunded | Self::Expired)
    }

    /// Returns the static slice of valid target states reachable from `self`.
    ///
    /// Note that `Disputed -> Disputed` represents an allowed single appeal
    /// transition that updates appeal metadata without leaving `Disputed`.
    pub const fn allowed_targets(self) -> &'static [EscrowState] {
        match self {
            Self::Pending => &[Self::Funded, Self::Expired],
            Self::Funded => &[Self::Disputed, Self::Released, Self::Expired],
            Self::Disputed => &[Self::Disputed, Self::Released, Self::Refunded],
            Self::Released | Self::Refunded | Self::Expired => &[],
        }
    }
}

/// Actions that attempt to transition an escrow state machine.
#[derive(Copy, Clone, Debug, Eq, PartialEq, Hash)]
pub enum EscrowAction {
    /// Confirm on-chain funding (`Pending -> Funded`).
    Fund,
    /// Client releases funds directly to freelancer (`Funded -> Released`).
    DirectRelease,
    /// Party opens a dispute (`Funded -> Disputed`).
    RaiseDispute,
    /// Arbitrator quorum resolves an open dispute (`Disputed -> Released | Refunded`).
    ResolveDispute,
    /// Escalate a disputed escrow to a new appeal target (`Disputed -> Disputed`).
    AppealDispute,
    /// System releases funds to freelancer after arbitrator timeout (`Disputed -> Released`).
    TimeoutRelease,
    /// Mark an unsettled escrow as expired after its deadline (`Pending | Funded -> Expired`).
    Expire,
}

/// Resolution decision applied when closing a dispute.
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
pub enum ReleaseDecision {
    ReleaseToFreelancer,
    RefundToClient,
    Split {
        freelancer_percent: u8,
        client_percent: u8,
    },
}

impl ReleaseDecision {
    /// Target state resulting from this release decision.
    pub const fn target_state(self) -> EscrowState {
        match self {
            Self::RefundToClient => EscrowState::Refunded,
            Self::ReleaseToFreelancer | Self::Split { .. } => EscrowState::Released,
        }
    }
}

/// Explicit rejection reasons returned by transition guards.
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
pub enum GuardError {
    /// The action is not permitted from the current state.
    InvalidTransition {
        from: EscrowState,
        action: EscrowAction,
    },
    /// The escrow is already in a terminal state and cannot change further.
    TerminalState { state: EscrowState },
    /// Client, freelancer, or arbitrator addresses violate separation invariants.
    InvalidParties,
    /// A required identifier or string field was empty or whitespace-only.
    EmptyValue,
    /// The escrow amount must be strictly positive.
    InvalidAmount,
    /// The escrow deadline must be strictly in the future relative to creation time.
    InvalidDeadline,
    /// The caller is not authorized to perform this action.
    UnauthorizedActor,
    /// One of the approvers is not a member of the active arbitrator set.
    UnauthorizedApprover,
    /// The same arbitrator address appeared more than once in `approved_by`.
    DuplicateApprover,
    /// Fewer valid unique arbitrator approvals were supplied than required.
    InsufficientQuorum { required: usize, provided: usize },
    /// Split percentages must sum to exactly 100.
    InvalidSplit {
        freelancer_percent: u8,
        client_percent: u8,
    },
    /// A deadline-gated action was attempted before the deadline timestamp.
    DeadlineNotReached { now: u64, deadline: u64 },
    /// An appeal was attempted after the appeal deadline elapsed.
    AppealDeadlinePassed { now: u64, appeal_deadline: u64 },
    /// The dispute has already been appealed once.
    AlreadyAppealed,
    /// The proposed appeal target is empty or conflicts with an escrow party.
    InvalidAppealTarget,
    /// Timestamp arithmetic overflowed `u64`.
    TimestampOverflow,
}

/// Read-only view of an escrow passed into transition guards.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EscrowSnapshot<'a> {
    pub state: EscrowState,
    pub client: &'a str,
    pub freelancer: &'a str,
    pub arbitrators: &'a [&'a str],
    pub deadline: u64,
    pub appeal_deadline: Option<u64>,
    pub appealed: bool,
}

/// Pure result returned by a passing transition guard.
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
pub struct TransitionOutcome {
    pub from: EscrowState,
    pub to: EscrowState,
    pub action: EscrowAction,
    pub new_appeal_deadline: Option<u64>,
    pub release: Option<ReleaseDecision>,
}

/// Returns `true` when `from -> to` is present in the explicit transition table.
pub fn can_transition(from: EscrowState, to: EscrowState) -> bool {
    let targets = from.allowed_targets();
    let mut i = 0;
    while i < targets.len() {
        if targets[i] == to {
            return true;
        }
        i += 1;
    }
    false
}

/// Computes the 2/3 supermajority quorum required for `arbitrator_count`.
///
/// Fails closed by returning `None` when `arbitrator_count == 0`.
pub const fn required_quorum(arbitrator_count: usize) -> Option<usize> {
    if arbitrator_count == 0 {
        return None;
    }
    match arbitrator_count.checked_mul(2) {
        Some(doubled) => Some(doubled.div_ceil(3)),
        None => None,
    }
}

#[inline]
fn is_blank(value: &str) -> bool {
    value.trim().is_empty()
}

fn contains_str(haystack: &[&str], needle: &str) -> bool {
    let mut i = 0;
    while i < haystack.len() {
        if haystack[i] == needle {
            return true;
        }
        i += 1;
    }
    false
}

fn ensure_state(
    from: EscrowState,
    action: EscrowAction,
    allowed: &[EscrowState],
) -> Result<(), GuardError> {
    if from.is_terminal() {
        return Err(GuardError::TerminalState { state: from });
    }
    let mut i = 0;
    while i < allowed.len() {
        if allowed[i] == from {
            return Ok(());
        }
        i += 1;
    }
    Err(GuardError::InvalidTransition { from, action })
}

/// Validates parameters for creating a new escrow in `EscrowState::Pending`.
pub fn validate_creation(
    client: &str,
    freelancer: &str,
    arbitrators: &[&str],
    amount: u128,
    deadline: u64,
    now: u64,
) -> Result<(), GuardError> {
    if is_blank(client) || is_blank(freelancer) {
        return Err(GuardError::EmptyValue);
    }
    if client == freelancer {
        return Err(GuardError::InvalidParties);
    }
    if amount == 0 {
        return Err(GuardError::InvalidAmount);
    }
    if deadline <= now {
        return Err(GuardError::InvalidDeadline);
    }
    if arbitrators.is_empty() {
        return Err(GuardError::InvalidParties);
    }

    let mut i = 0;
    while i < arbitrators.len() {
        let arb = arbitrators[i];
        if is_blank(arb) {
            return Err(GuardError::EmptyValue);
        }
        if arb == client || arb == freelancer {
            return Err(GuardError::InvalidParties);
        }
        let mut j = i + 1;
        while j < arbitrators.len() {
            if arbitrators[j] == arb {
                return Err(GuardError::DuplicateApprover);
            }
            j += 1;
        }
        i += 1;
    }

    Ok(())
}

/// Guard for `Pending -> Funded`.
pub fn guard_fund(
    snapshot: &EscrowSnapshot<'_>,
    tx_hash: &str,
) -> Result<TransitionOutcome, GuardError> {
    ensure_state(snapshot.state, EscrowAction::Fund, &[EscrowState::Pending])?;
    if is_blank(tx_hash) {
        return Err(GuardError::EmptyValue);
    }
    Ok(TransitionOutcome {
        from: snapshot.state,
        to: EscrowState::Funded,
        action: EscrowAction::Fund,
        new_appeal_deadline: None,
        release: None,
    })
}

/// Guard for `Funded -> Released` initiated directly by the client.
pub fn guard_direct_release(
    snapshot: &EscrowSnapshot<'_>,
    actor: &str,
) -> Result<TransitionOutcome, GuardError> {
    ensure_state(
        snapshot.state,
        EscrowAction::DirectRelease,
        &[EscrowState::Funded],
    )?;
    if is_blank(actor) {
        return Err(GuardError::EmptyValue);
    }
    if actor != snapshot.client {
        return Err(GuardError::UnauthorizedActor);
    }
    Ok(TransitionOutcome {
        from: snapshot.state,
        to: EscrowState::Released,
        action: EscrowAction::DirectRelease,
        new_appeal_deadline: None,
        release: Some(ReleaseDecision::ReleaseToFreelancer),
    })
}

/// Guard for `Funded -> Disputed`.
///
/// Only the client or freelancer may raise a dispute.
pub fn guard_raise_dispute(
    snapshot: &EscrowSnapshot<'_>,
    raised_by: &str,
    now: u64,
    appeal_window_secs: u64,
) -> Result<TransitionOutcome, GuardError> {
    ensure_state(
        snapshot.state,
        EscrowAction::RaiseDispute,
        &[EscrowState::Funded],
    )?;
    if is_blank(raised_by) {
        return Err(GuardError::EmptyValue);
    }
    if raised_by != snapshot.client && raised_by != snapshot.freelancer {
        return Err(GuardError::UnauthorizedActor);
    }
    let appeal_deadline = now
        .checked_add(appeal_window_secs)
        .ok_or(GuardError::TimestampOverflow)?;
    Ok(TransitionOutcome {
        from: snapshot.state,
        to: EscrowState::Disputed,
        action: EscrowAction::RaiseDispute,
        new_appeal_deadline: Some(appeal_deadline),
        release: None,
    })
}

/// Guard for `Disputed -> Released | Refunded`.
///
/// Enforces:
/// - Active `Disputed` state
/// - Valid split percentages summing to exactly 100
/// - Non-empty arbitrator set (fail closed)
/// - Every approver belongs to `snapshot.arbitrators`
/// - No duplicate approvers
/// - Unique approver count >= `ceil(2 * arbitrator_count / 3)`
pub fn guard_resolve_dispute(
    snapshot: &EscrowSnapshot<'_>,
    decision: ReleaseDecision,
    approved_by: &[&str],
) -> Result<TransitionOutcome, GuardError> {
    ensure_state(
        snapshot.state,
        EscrowAction::ResolveDispute,
        &[EscrowState::Disputed],
    )?;

    if let ReleaseDecision::Split {
        freelancer_percent,
        client_percent,
    } = decision
    {
        let sum = (freelancer_percent as u16) + (client_percent as u16);
        if freelancer_percent > 100 || client_percent > 100 || sum != 100 {
            return Err(GuardError::InvalidSplit {
                freelancer_percent,
                client_percent,
            });
        }
    }

    let required = required_quorum(snapshot.arbitrators.len()).ok_or(GuardError::InvalidParties)?;

    let mut i = 0;
    while i < approved_by.len() {
        let approver = approved_by[i];
        if is_blank(approver) {
            return Err(GuardError::EmptyValue);
        }
        if !contains_str(snapshot.arbitrators, approver) {
            return Err(GuardError::UnauthorizedApprover);
        }
        let mut j = i + 1;
        while j < approved_by.len() {
            if approved_by[j] == approver {
                return Err(GuardError::DuplicateApprover);
            }
            j += 1;
        }
        i += 1;
    }

    if approved_by.len() < required {
        return Err(GuardError::InsufficientQuorum {
            required,
            provided: approved_by.len(),
        });
    }

    Ok(TransitionOutcome {
        from: snapshot.state,
        to: decision.target_state(),
        action: EscrowAction::ResolveDispute,
        new_appeal_deadline: None,
        release: Some(decision),
    })
}

/// Guard for `Disputed -> Disputed` (single-use appeal escalation).
pub fn guard_appeal_dispute(
    snapshot: &EscrowSnapshot<'_>,
    appeal_target: &str,
    now: u64,
    appeal_extension_secs: u64,
) -> Result<TransitionOutcome, GuardError> {
    ensure_state(
        snapshot.state,
        EscrowAction::AppealDispute,
        &[EscrowState::Disputed],
    )?;
    if snapshot.appealed {
        return Err(GuardError::AlreadyAppealed);
    }
    if is_blank(appeal_target)
        || appeal_target == snapshot.client
        || appeal_target == snapshot.freelancer
    {
        return Err(GuardError::InvalidAppealTarget);
    }
    if let Some(appeal_deadline) = snapshot.appeal_deadline {
        if now > appeal_deadline {
            return Err(GuardError::AppealDeadlinePassed {
                now,
                appeal_deadline,
            });
        }
    }
    let new_deadline = now
        .checked_add(appeal_extension_secs)
        .ok_or(GuardError::TimestampOverflow)?;
    Ok(TransitionOutcome {
        from: snapshot.state,
        to: EscrowState::Disputed,
        action: EscrowAction::AppealDispute,
        new_appeal_deadline: Some(new_deadline),
        release: None,
    })
}

/// Guard for `Disputed -> Released` when the escrow deadline expires during a dispute.
pub fn guard_timeout_release(
    snapshot: &EscrowSnapshot<'_>,
    now: u64,
) -> Result<TransitionOutcome, GuardError> {
    ensure_state(
        snapshot.state,
        EscrowAction::TimeoutRelease,
        &[EscrowState::Disputed],
    )?;
    if now < snapshot.deadline {
        return Err(GuardError::DeadlineNotReached {
            now,
            deadline: snapshot.deadline,
        });
    }
    Ok(TransitionOutcome {
        from: snapshot.state,
        to: EscrowState::Released,
        action: EscrowAction::TimeoutRelease,
        new_appeal_deadline: None,
        release: Some(ReleaseDecision::ReleaseToFreelancer),
    })
}

/// Guard for `Pending | Funded -> Expired` once the escrow deadline has elapsed.
pub fn guard_expire(
    snapshot: &EscrowSnapshot<'_>,
    now: u64,
) -> Result<TransitionOutcome, GuardError> {
    ensure_state(
        snapshot.state,
        EscrowAction::Expire,
        &[EscrowState::Pending, EscrowState::Funded],
    )?;
    if now < snapshot.deadline {
        return Err(GuardError::DeadlineNotReached {
            now,
            deadline: snapshot.deadline,
        });
    }
    Ok(TransitionOutcome {
        from: snapshot.state,
        to: EscrowState::Expired,
        action: EscrowAction::Expire,
        new_appeal_deadline: None,
        release: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const ARBS: [&str; 3] = ["arb1", "arb2", "arb3"];
    const ALL_STATES: [EscrowState; 6] = [
        EscrowState::Pending,
        EscrowState::Funded,
        EscrowState::Disputed,
        EscrowState::Released,
        EscrowState::Refunded,
        EscrowState::Expired,
    ];

    fn snapshot(state: EscrowState) -> EscrowSnapshot<'static> {
        EscrowSnapshot {
            state,
            client: "client",
            freelancer: "freelancer",
            arbitrators: &ARBS,
            deadline: 1_000,
            appeal_deadline: Some(500),
            appealed: false,
        }
    }

    #[test]
    fn terminal_states_have_no_outgoing_transitions() {
        for state in ALL_STATES {
            let expected = matches!(
                state,
                EscrowState::Released | EscrowState::Refunded | EscrowState::Expired
            );
            assert_eq!(state.is_terminal(), expected);
            if state.is_terminal() {
                assert!(state.allowed_targets().is_empty());
                for target in ALL_STATES {
                    assert!(!can_transition(state, target));
                }
            }
        }
    }

    #[test]
    fn transition_table_matches_specification() {
        assert!(can_transition(EscrowState::Pending, EscrowState::Funded));
        assert!(can_transition(EscrowState::Pending, EscrowState::Expired));
        assert!(!can_transition(EscrowState::Pending, EscrowState::Released));
        assert!(!can_transition(EscrowState::Pending, EscrowState::Disputed));

        assert!(can_transition(EscrowState::Funded, EscrowState::Disputed));
        assert!(can_transition(EscrowState::Funded, EscrowState::Released));
        assert!(can_transition(EscrowState::Funded, EscrowState::Expired));
        assert!(!can_transition(EscrowState::Funded, EscrowState::Pending));
        assert!(!can_transition(EscrowState::Funded, EscrowState::Refunded));

        assert!(can_transition(EscrowState::Disputed, EscrowState::Disputed));
        assert!(can_transition(EscrowState::Disputed, EscrowState::Released));
        assert!(can_transition(EscrowState::Disputed, EscrowState::Refunded));
        assert!(!can_transition(EscrowState::Disputed, EscrowState::Expired));
        assert!(!can_transition(EscrowState::Disputed, EscrowState::Funded));
    }

    #[test]
    fn required_quorum_is_fail_closed_two_thirds() {
        assert_eq!(required_quorum(0), None);
        assert_eq!(required_quorum(1), Some(1));
        assert_eq!(required_quorum(2), Some(2));
        assert_eq!(required_quorum(3), Some(2));
        assert_eq!(required_quorum(4), Some(3));
        assert_eq!(required_quorum(5), Some(4));
        assert_eq!(required_quorum(6), Some(4));
    }

    #[test]
    fn validate_creation_enforces_invariants() {
        assert_eq!(
            validate_creation("client", "freelancer", &ARBS, 100, 1_000, 100),
            Ok(())
        );
        assert_eq!(
            validate_creation(" ", "freelancer", &ARBS, 100, 1_000, 100),
            Err(GuardError::EmptyValue)
        );
        assert_eq!(
            validate_creation("same", "same", &ARBS, 100, 1_000, 100),
            Err(GuardError::InvalidParties)
        );
        assert_eq!(
            validate_creation("client", "freelancer", &[], 100, 1_000, 100),
            Err(GuardError::InvalidParties)
        );
        assert_eq!(
            validate_creation("client", "freelancer", &["client"], 100, 1_000, 100),
            Err(GuardError::InvalidParties)
        );
        assert_eq!(
            validate_creation("client", "freelancer", &["arb1", "arb1"], 100, 1_000, 100),
            Err(GuardError::DuplicateApprover)
        );
        assert_eq!(
            validate_creation("client", "freelancer", &ARBS, 0, 1_000, 100),
            Err(GuardError::InvalidAmount)
        );
        assert_eq!(
            validate_creation("client", "freelancer", &ARBS, 100, 100, 100),
            Err(GuardError::InvalidDeadline)
        );
    }

    #[test]
    fn fund_guard_allows_only_pending_with_tx_hash() {
        assert_eq!(
            guard_fund(&snapshot(EscrowState::Pending), "0xabc"),
            Ok(TransitionOutcome {
                from: EscrowState::Pending,
                to: EscrowState::Funded,
                action: EscrowAction::Fund,
                new_appeal_deadline: None,
                release: None,
            })
        );
        assert_eq!(
            guard_fund(&snapshot(EscrowState::Pending), "   "),
            Err(GuardError::EmptyValue)
        );
        for state in ALL_STATES {
            if state == EscrowState::Pending {
                continue;
            }
            let err = guard_fund(&snapshot(state), "0xabc").unwrap_err();
            if state.is_terminal() {
                assert_eq!(err, GuardError::TerminalState { state });
            } else {
                assert_eq!(
                    err,
                    GuardError::InvalidTransition {
                        from: state,
                        action: EscrowAction::Fund
                    }
                );
            }
        }
    }

    #[test]
    fn direct_release_requires_funded_state_and_client_actor() {
        let outcome = guard_direct_release(&snapshot(EscrowState::Funded), "client").unwrap();
        assert_eq!(outcome.to, EscrowState::Released);
        assert_eq!(
            guard_direct_release(&snapshot(EscrowState::Funded), "freelancer"),
            Err(GuardError::UnauthorizedActor)
        );
        assert_eq!(
            guard_direct_release(&snapshot(EscrowState::Pending), "client"),
            Err(GuardError::InvalidTransition {
                from: EscrowState::Pending,
                action: EscrowAction::DirectRelease
            })
        );
    }

    #[test]
    fn raise_dispute_requires_party_and_funded_state() {
        let client_out = guard_raise_dispute(&snapshot(EscrowState::Funded), "client", 100, 50).unwrap();
        assert_eq!(client_out.to, EscrowState::Disputed);
        assert_eq!(client_out.new_appeal_deadline, Some(150));

        let freelancer_out =
            guard_raise_dispute(&snapshot(EscrowState::Funded), "freelancer", 100, 50).unwrap();
        assert_eq!(freelancer_out.to, EscrowState::Disputed);

        assert_eq!(
            guard_raise_dispute(&snapshot(EscrowState::Funded), "attacker", 100, 50),
            Err(GuardError::UnauthorizedActor)
        );
        assert_eq!(
            guard_raise_dispute(&snapshot(EscrowState::Funded), "client", u64::MAX, 1),
            Err(GuardError::TimestampOverflow)
        );
    }

    #[test]
    fn resolve_dispute_rejects_duplicates_unauthorized_and_bad_splits() {
        let disputed = snapshot(EscrowState::Disputed);

        // Happy paths: release, refund, and valid split.
        assert_eq!(
            guard_resolve_dispute(&disputed, ReleaseDecision::ReleaseToFreelancer, &["arb1", "arb2"])
                .unwrap()
                .to,
            EscrowState::Released
        );
        assert_eq!(
            guard_resolve_dispute(&disputed, ReleaseDecision::RefundToClient, &["arb2", "arb3"])
                .unwrap()
                .to,
            EscrowState::Refunded
        );
        assert_eq!(
            guard_resolve_dispute(
                &disputed,
                ReleaseDecision::Split {
                    freelancer_percent: 60,
                    client_percent: 40
                },
                &["arb1", "arb3"]
            )
            .unwrap()
            .to,
            EscrowState::Released
        );

        // Duplicate approver cannot inflate quorum.
        assert_eq!(
            guard_resolve_dispute(&disputed, ReleaseDecision::ReleaseToFreelancer, &["arb1", "arb1"]),
            Err(GuardError::DuplicateApprover)
        );

        // Unauthorized approver rejected.
        assert_eq!(
            guard_resolve_dispute(
                &disputed,
                ReleaseDecision::ReleaseToFreelancer,
                &["arb1", "mallory"]
            ),
            Err(GuardError::UnauthorizedApprover)
        );

        // Quorum shortfall rejected.
        assert_eq!(
            guard_resolve_dispute(&disputed, ReleaseDecision::ReleaseToFreelancer, &["arb1"]),
            Err(GuardError::InsufficientQuorum {
                required: 2,
                provided: 1
            })
        );

        // Empty arbitrator set fails closed.
        let no_arbs = EscrowSnapshot {
            arbitrators: &[],
            ..disputed.clone()
        };
        assert_eq!(
            guard_resolve_dispute(&no_arbs, ReleaseDecision::ReleaseToFreelancer, &["arb1"]),
            Err(GuardError::InvalidParties)
        );

        // Bad splits rejected.
        assert_eq!(
            guard_resolve_dispute(
                &disputed,
                ReleaseDecision::Split {
                    freelancer_percent: 60,
                    client_percent: 60
                },
                &["arb1", "arb2"]
            ),
            Err(GuardError::InvalidSplit {
                freelancer_percent: 60,
                client_percent: 60
            })
        );
        assert_eq!(
            guard_resolve_dispute(
                &disputed,
                ReleaseDecision::Split {
                    freelancer_percent: 30,
                    client_percent: 69
                },
                &["arb1", "arb2"]
            ),
            Err(GuardError::InvalidSplit {
                freelancer_percent: 30,
                client_percent: 69
            })
        );
    }

    #[test]
    fn appeal_dispute_is_single_use_and_respects_deadline() {
        let disputed = snapshot(EscrowState::Disputed);
        let ok = guard_appeal_dispute(&disputed, "appeal-panel", 500, 1_000).unwrap();
        assert_eq!(ok.to, EscrowState::Disputed);
        assert_eq!(ok.new_appeal_deadline, Some(1_500));

        assert_eq!(
            guard_appeal_dispute(&disputed, "appeal-panel", 501, 1_000),
            Err(GuardError::AppealDeadlinePassed {
                now: 501,
                appeal_deadline: 500
            })
        );
        assert_eq!(
            guard_appeal_dispute(&disputed, "client", 200, 1_000),
            Err(GuardError::InvalidAppealTarget)
        );
        assert_eq!(
            guard_appeal_dispute(&disputed, "freelancer", 200, 1_000),
            Err(GuardError::InvalidAppealTarget)
        );
        assert_eq!(
            guard_appeal_dispute(&disputed, "   ", 200, 1_000),
            Err(GuardError::InvalidAppealTarget)
        );

        let already_appealed = EscrowSnapshot {
            appealed: true,
            ..disputed
        };
        assert_eq!(
            guard_appeal_dispute(&already_appealed, "second-panel", 200, 1_000),
            Err(GuardError::AlreadyAppealed)
        );
    }

    #[test]
    fn timeout_release_and_expire_enforce_deadlines_and_states() {
        assert_eq!(
            guard_timeout_release(&snapshot(EscrowState::Disputed), 999),
            Err(GuardError::DeadlineNotReached {
                now: 999,
                deadline: 1_000
            })
        );
        assert_eq!(
            guard_timeout_release(&snapshot(EscrowState::Disputed), 1_000)
                .unwrap()
                .to,
            EscrowState::Released
        );

        assert_eq!(
            guard_expire(&snapshot(EscrowState::Pending), 999),
            Err(GuardError::DeadlineNotReached {
                now: 999,
                deadline: 1_000
            })
        );
        assert_eq!(
            guard_expire(&snapshot(EscrowState::Pending), 1_000)
                .unwrap()
                .to,
            EscrowState::Expired
        );
        assert_eq!(
            guard_expire(&snapshot(EscrowState::Funded), 1_000)
                .unwrap()
                .to,
            EscrowState::Expired
        );
        assert_eq!(
            guard_expire(&snapshot(EscrowState::Disputed), 1_000),
            Err(GuardError::InvalidTransition {
                from: EscrowState::Disputed,
                action: EscrowAction::Expire
            })
        );
    }

    #[test]
    fn full_disallowed_matrix_rejects_every_invalid_state() {
        for state in ALL_STATES {
            if state != EscrowState::Funded {
                assert!(guard_direct_release(&snapshot(state), "client").is_err());
                assert!(guard_raise_dispute(&snapshot(state), "client", 10, 10).is_err());
            }
            if state != EscrowState::Disputed {
                assert!(guard_resolve_dispute(
                    &snapshot(state),
                    ReleaseDecision::ReleaseToFreelancer,
                    &["arb1", "arb2"]
                )
                .is_err());
                assert!(guard_appeal_dispute(&snapshot(state), "panel", 10, 10).is_err());
                assert!(guard_timeout_release(&snapshot(state), 2_000).is_err());
            }
            if state != EscrowState::Pending && state != EscrowState::Funded {
                assert!(guard_expire(&snapshot(state), 2_000).is_err());
            }
        }
    }
}
