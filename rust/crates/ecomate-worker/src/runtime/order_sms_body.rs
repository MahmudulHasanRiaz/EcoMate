//! Wave 17: order-SMS processor body logic (Node
//! order-sms.processor.ts + sms-gateway-circuit.ts). Pure circuit
//! breaker + reference derivation + relay-outcome decision here;
//! DB load/settle + relay HTTP in the worker bin seam body.
//! DelayedError has no bullmq-official equivalent yet: transient
//! outcomes return Retryable with the wake time in the message and
//! BullMQ backoff governs — named gap, row stays 'queued' either
//! way (never settled on hope, never double-charged: reference
//! rules below are exact).

pub const SMS_OUTBOX_MAX_AGE_MS: i64 = 24 * 60 * 60 * 1000;
pub const SMS_OUTBOX_MAX_TRANSIENT_ATTEMPTS: u32 = 200;
pub const SMS_CIRCUIT_FAILURE_THRESHOLD: u32 = 3;
pub const SMS_CIRCUIT_PROBE_DELAYS_MS: [i64; 5] = [60_000, 120_000, 300_000, 600_000, 900_000];
pub const SMS_CIRCUIT_PROBE_LEASE_MS: i64 = 30_000;
pub const SMS_TRANSIENT_RETRY_DELAY_MS: i64 = 60_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CircuitAcquire {
    Allowed { probe: bool },
    Denied { retry_at_ms: i64 },
}

/// Node SmsGatewayCircuitBreaker, field-for-field.
#[derive(Debug, Default)]
pub struct SmsCircuit {
    consecutive_failures: u32,
    open: bool,
    probe_step: usize,
    next_probe_at: i64,
    probe_lease_until: i64,
}

impl SmsCircuit {
    pub fn acquire(&mut self, now_ms: i64) -> CircuitAcquire {
        if !self.open {
            return CircuitAcquire::Allowed { probe: false };
        }
        if now_ms < self.next_probe_at || now_ms < self.probe_lease_until {
            return CircuitAcquire::Denied {
                retry_at_ms: self.next_probe_at.max(self.probe_lease_until),
            };
        }
        self.probe_lease_until = now_ms + SMS_CIRCUIT_PROBE_LEASE_MS;
        CircuitAcquire::Allowed { probe: true }
    }

    pub fn on_reachable(&mut self) {
        *self = Self::default();
    }

    /// Returns (open, retry_at_ms).
    pub fn on_transient_failure(&mut self, now_ms: i64, was_probe: bool) -> (bool, i64) {
        self.consecutive_failures += 1;
        self.probe_lease_until = 0;
        if was_probe || self.consecutive_failures >= SMS_CIRCUIT_FAILURE_THRESHOLD {
            if was_probe && self.open {
                self.probe_step = (self.probe_step + 1).min(SMS_CIRCUIT_PROBE_DELAYS_MS.len() - 1);
            } else if !self.open {
                self.probe_step = 0;
            }
            self.open = true;
            self.next_probe_at = now_ms + SMS_CIRCUIT_PROBE_DELAYS_MS[self.probe_step];
            (true, self.next_probe_at)
        } else {
            (false, now_ms + SMS_TRANSIENT_RETRY_DELAY_MS)
        }
    }

    pub fn is_open(&self) -> bool {
        self.open
    }
}

/// Deterministic 0–30s stagger per log row (Node hash verbatim:
/// JS charCodeAt = UTF-16 code units).
pub fn sms_wake_jitter_ms(log_id: &str) -> i64 {
    let mut hash: u32 = 0;
    for unit in log_id.encode_utf16() {
        hash = hash.wrapping_mul(31).wrapping_add(u32::from(unit));
    }
    i64::from(hash % 30_000)
}

/// Relay reference derivation (Node): after a refunded send_failed
/// a NEW attempt-suffixed reference; after a transient, reuse the
/// in-flight `(ref=...)` recorded in the error text; else log id.
pub fn relay_reference(log_id: &str, error: Option<&str>, attempts: u32) -> String {
    let err = error.unwrap_or_default();
    if err.starts_with("send_failed") {
        return format!("{log_id}:a{attempts}");
    }
    if let Some(start) = err.find("(ref=") {
        let rest = &err[start + 5..];
        if let Some(end) = rest.find(')') {
            return rest[..end].to_string();
        }
    }
    log_id.to_string()
}

/// What the seam body must do with a relay result.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RelayDecision {
    SettleSent,
    /// Refunded send_failed: record attempt, stay queued, retry
    /// under a fresh reference when the circuit allows.
    DeferRefunded,
    /// send_failed without refund: settle failed, never retry
    /// (fresh reference would double-charge).
    SettleFailedNoRetry,
    /// Permanent refusal: settle failed with the exact reason.
    SettleFailed(String),
}

pub fn relay_decision(sent: bool, reason: Option<&str>, refunded: Option<bool>) -> RelayDecision {
    if sent || reason == Some("duplicate_reference") {
        return RelayDecision::SettleSent;
    }
    match reason {
        Some("send_failed") if refunded == Some(false) => RelayDecision::SettleFailedNoRetry,
        Some("send_failed") | None => RelayDecision::DeferRefunded,
        Some(other) => RelayDecision::SettleFailed(other.to_string()),
    }
}

#[cfg(test)]
#[allow(clippy::panic, clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn circuit_opens_after_threshold_and_probes() {
        let mut c = SmsCircuit::default();
        assert_eq!(c.acquire(0), CircuitAcquire::Allowed { probe: false });
        assert_eq!(c.on_transient_failure(0, false), (false, 60_000));
        c.on_transient_failure(0, false);
        assert_eq!(c.on_transient_failure(0, false), (true, 60_000));
        assert!(c.is_open());
        assert_eq!(
            c.acquire(1_000),
            CircuitAcquire::Denied {
                retry_at_ms: 60_000
            }
        );
        assert_eq!(c.acquire(60_000), CircuitAcquire::Allowed { probe: true });
        // Second caller blocked by probe lease.
        assert!(matches!(c.acquire(60_001), CircuitAcquire::Denied { .. }));
        // Failed probe: next spacing 120s.
        assert_eq!(c.on_transient_failure(60_000, true), (true, 180_000));
        c.on_reachable();
        assert!(!c.is_open());
    }

    #[test]
    fn reference_rules_exact() {
        assert_eq!(relay_reference("L1", None, 1), "L1");
        assert_eq!(
            relay_reference("L1", Some("platform_unavailable: x (ref=L1:a2)"), 3),
            "L1:a2"
        );
        assert_eq!(
            relay_reference("L1", Some("send_failed: refunded (ref=L1)"), 2),
            "L1:a2"
        );
    }

    #[test]
    fn decision_table() {
        assert_eq!(relay_decision(true, None, None), RelayDecision::SettleSent);
        assert_eq!(
            relay_decision(false, Some("duplicate_reference"), None),
            RelayDecision::SettleSent
        );
        assert_eq!(
            relay_decision(false, Some("send_failed"), Some(true)),
            RelayDecision::DeferRefunded
        );
        assert_eq!(
            relay_decision(false, Some("send_failed"), Some(false)),
            RelayDecision::SettleFailedNoRetry
        );
        assert_eq!(
            relay_decision(false, Some("sms_balance_exhausted"), None),
            RelayDecision::SettleFailed("sms_balance_exhausted".into())
        );
        assert!(sms_wake_jitter_ms("abc") < 30_000);
    }
}
