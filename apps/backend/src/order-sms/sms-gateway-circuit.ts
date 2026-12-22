/**
 * SMS outbox circuit breaker (Boss, 2026-12-22).
 *
 * The OrderSmsLog row is the durable outbox: it is written 'queued'
 * before any send attempt and only settles 'sent'/'failed' on a real
 * outcome. This breaker decides WHEN a queued row may try the gateway
 * again, so a gateway outage can neither lose SMS nor turn the queue
 * into a retry storm:
 *
 *  - Transient failures (gateway down/busy, relay 5xx/429/timeout)
 *    never settle a row 'failed' while it is younger than
 *    SMS_OUTBOX_MAX_AGE_MS. The job is delayed, not retried in a loop.
 *  - After SMS_CIRCUIT_FAILURE_THRESHOLD consecutive transient
 *    failures the circuit OPENS: queued jobs that wake up do not call
 *    the gateway at all, they re-delay until the next probe time
 *    without burning a send attempt.
 *  - Exactly one probe (per worker process) may try the gateway when
 *    the probe time arrives; a lease stops every other queued SMS
 *    from probing at the same moment. Probe spacing grows
 *    1m -> 2m -> 5m -> 10m -> 15m (cap), so an hours-long outage costs
 *    a handful of probe sends, not one retry per queued SMS.
 *  - Any reachable-gateway outcome (sent, duplicate, or a permanent
 *    refusal such as invalid number / balance exhausted) closes the
 *    circuit; delayed jobs then drain on their staggered wake times.
 *  - Hard stops, so no loop can run forever: a queued row older than
 *    SMS_OUTBOX_MAX_AGE_MS expires 'failed', and a row that somehow
 *    accumulates SMS_OUTBOX_MAX_TRANSIENT_ATTEMPTS real send attempts
 *    settles 'failed' instead of trying again.
 */

export const SMS_OUTBOX_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const SMS_OUTBOX_MAX_TRANSIENT_ATTEMPTS = 200;
export const SMS_CIRCUIT_FAILURE_THRESHOLD = 3;
export const SMS_CIRCUIT_PROBE_DELAYS_MS = [
  60_000, 120_000, 300_000, 600_000, 900_000,
] as const;
export const SMS_CIRCUIT_PROBE_LEASE_MS = 30_000;
/** First re-delay for a transient failure before the circuit opens. */
export const SMS_TRANSIENT_RETRY_DELAY_MS = 60_000;

export type CircuitAcquire =
  | { allowed: true; probe: boolean }
  | { allowed: false; retryAt: number };

export class SmsGatewayCircuitBreaker {
  private consecutiveTransientFailures = 0;
  private open = false;
  private probeStep = 0;
  private nextProbeAt = 0;
  private probeLeaseUntil = 0;

  /**
   * May this job call the gateway now? When the circuit is open and a
   * probe is due, the first caller claims the probe lease; every
   * other caller is told to wait, so only one SMS tests the gateway.
   */
  acquire(now: number): CircuitAcquire {
    if (!this.open) return { allowed: true, probe: false };
    if (now < this.nextProbeAt || now < this.probeLeaseUntil) {
      return {
        allowed: false,
        retryAt: Math.max(this.nextProbeAt, this.probeLeaseUntil),
      };
    }
    this.probeLeaseUntil = now + SMS_CIRCUIT_PROBE_LEASE_MS;
    return { allowed: true, probe: true };
  }

  /** Gateway answered (sent / duplicate / permanent refusal): close. */
  onReachable(): void {
    this.consecutiveTransientFailures = 0;
    this.open = false;
    this.probeStep = 0;
    this.nextProbeAt = 0;
    this.probeLeaseUntil = 0;
  }

  /**
   * A transient failure. Returns when the failed job may wake again:
   * the next probe time once the circuit is open, otherwise a plain
   * one-minute delay. A failed probe re-opens with the next, longer
   * probe spacing.
   */
  onTransientFailure(
    now: number,
    wasProbe: boolean,
  ): { open: boolean; retryAt: number } {
    this.consecutiveTransientFailures += 1;
    this.probeLeaseUntil = 0;
    if (
      wasProbe ||
      this.consecutiveTransientFailures >= SMS_CIRCUIT_FAILURE_THRESHOLD
    ) {
      if (wasProbe && this.open) {
        this.probeStep = Math.min(
          this.probeStep + 1,
          SMS_CIRCUIT_PROBE_DELAYS_MS.length - 1,
        );
      } else if (!this.open) {
        this.probeStep = 0;
      }
      this.open = true;
      this.nextProbeAt = now + SMS_CIRCUIT_PROBE_DELAYS_MS[this.probeStep];
      return { open: true, retryAt: this.nextProbeAt };
    }
    return { open: false, retryAt: now + SMS_TRANSIENT_RETRY_DELAY_MS };
  }

  get isOpen(): boolean {
    return this.open;
  }
}

/**
 * Deterministic 0-30s stagger per log row, so jobs delayed to the
 * same probe time do not all wake (and, once the circuit closes, do
 * not all hit the recovering gateway) in the same instant.
 */
export function smsWakeJitterMs(logId: string): number {
  let hash = 0;
  for (let i = 0; i < logId.length; i += 1) {
    hash = (hash * 31 + logId.charCodeAt(i)) >>> 0;
  }
  return hash % 30_000;
}
