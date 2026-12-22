import {
  SmsGatewayCircuitBreaker,
  smsWakeJitterMs,
} from './sms-gateway-circuit';

describe('SmsGatewayCircuitBreaker', () => {
  it('stays closed for isolated transient failures, opens at threshold', () => {
    const circuit = new SmsGatewayCircuitBreaker();
    const t0 = 1_000_000;
    expect(circuit.acquire(t0)).toEqual({ allowed: true, probe: false });
    expect(circuit.onTransientFailure(t0, false)).toEqual({
      open: false,
      retryAt: t0 + 60_000,
    });
    expect(circuit.onTransientFailure(t0, false).open).toBe(false);
    const third = circuit.onTransientFailure(t0, false);
    expect(third).toEqual({ open: true, retryAt: t0 + 60_000 });
    expect(circuit.isOpen).toBe(true);
  });

  it('while open, queued jobs are denied without a gateway call', () => {
    const circuit = new SmsGatewayCircuitBreaker();
    const t0 = 1_000_000;
    for (let i = 0; i < 3; i += 1) circuit.onTransientFailure(t0, false);
    expect(circuit.acquire(t0 + 1_000)).toEqual({
      allowed: false,
      retryAt: t0 + 60_000,
    });
    expect(circuit.acquire(t0 + 59_999).allowed).toBe(false);
  });

  it('exactly one probe is leased when the probe time arrives', () => {
    const circuit = new SmsGatewayCircuitBreaker();
    const t0 = 1_000_000;
    for (let i = 0; i < 3; i += 1) circuit.onTransientFailure(t0, false);
    expect(circuit.acquire(t0 + 60_000)).toEqual({
      allowed: true,
      probe: true,
    });
    // Every other queued SMS waits out the probe lease.
    expect(circuit.acquire(t0 + 60_000)).toEqual({
      allowed: false,
      retryAt: t0 + 90_000,
    });
    expect(circuit.acquire(t0 + 89_999).allowed).toBe(false);
  });

  it('failed probes back off 2m, 5m, 10m, then cap at 15m', () => {
    const circuit = new SmsGatewayCircuitBreaker();
    let now = 1_000_000;
    for (let i = 0; i < 3; i += 1) circuit.onTransientFailure(now, false);
    const spacings = [120_000, 300_000, 600_000, 900_000, 900_000];
    now += 60_000;
    for (const spacing of spacings) {
      expect(circuit.acquire(now)).toEqual({ allowed: true, probe: true });
      const result = circuit.onTransientFailure(now, true);
      expect(result).toEqual({ open: true, retryAt: now + spacing });
      now += spacing;
    }
  });

  it('a reachable gateway closes the circuit and resets spacing', () => {
    const circuit = new SmsGatewayCircuitBreaker();
    const t0 = 1_000_000;
    for (let i = 0; i < 3; i += 1) circuit.onTransientFailure(t0, false);
    expect(circuit.acquire(t0 + 60_000).allowed).toBe(true);
    circuit.onReachable();
    expect(circuit.isOpen).toBe(false);
    expect(circuit.acquire(t0 + 60_000)).toEqual({
      allowed: true,
      probe: false,
    });
    // Failure counting restarts from zero after recovery.
    expect(circuit.onTransientFailure(t0, false).open).toBe(false);
  });

  it('wake jitter is deterministic and bounded to 30s', () => {
    for (const id of ['log-1', 'log-2', 'a'.repeat(36)]) {
      const jitter = smsWakeJitterMs(id);
      expect(jitter).toBe(smsWakeJitterMs(id));
      expect(jitter).toBeGreaterThanOrEqual(0);
      expect(jitter).toBeLessThan(30_000);
    }
  });
});
