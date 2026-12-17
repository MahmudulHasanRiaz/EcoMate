import type { PlatformTx } from '../database';
import { applyTlsProbeResults } from './jobs.writes.drizzle';

/**
 * Fake-tx spec for jobs.writes (P5-D): TLS batch apply — transition
 * vs touch branch, missing-row partial success, verificationToken
 * never selected.
 */

interface CapturedCall {
  text: string;
  params: unknown[];
}

function fakeTx(responses: Array<Array<Record<string, unknown>>>) {
  const calls: CapturedCall[] = [];
  const queue = [...responses];
  const tx = {
    query: async (text: string, params: readonly unknown[] = []) => {
      calls.push({ text, params: [...params] });
      return queue.shift() ?? [];
    },
  };
  return { tx: tx as unknown as PlatformTx, calls };
}

describe('jobs.writes applyTlsProbeResults', () => {
  it('applies transition + touch, reports missing without throwing', async () => {
    const checkedAt = new Date('2026-12-17T12:00:00.000Z');
    const { tx, calls } = fakeTx([[{ id: 'd-1' }], [{ id: 'd-2' }], []]);
    const result = await applyTlsProbeResults(tx, [
      { id: 'd-1', host: 'a.example.com', tlsStatus: 'EXPIRED', checkedAt },
      { id: 'd-2', host: 'b.example.com', checkedAt },
      { id: 'd-3', host: 'c.example.com', tlsStatus: 'ACTIVE', checkedAt },
    ]);
    expect(result.applied.map((r) => r.id)).toEqual(['d-1', 'd-2']);
    expect(result.missing).toEqual([{ id: 'd-3', host: 'c.example.com' }]);
    expect(calls[0].text).toContain('"tlsStatus" = $2');
    expect(calls[0].params).toEqual([
      'd-1',
      'EXPIRED',
      '2026-12-17T12:00:00.000',
    ]);
    expect(calls[1].text).not.toContain('"tlsStatus" =');
    expect(calls[1].text).toContain('"lastCheckedAt" = $2');
    for (const call of calls) {
      expect(call.text).not.toContain('verificationToken');
    }
  });

  it('empty batch is a no-op', async () => {
    const { tx, calls } = fakeTx([]);
    await expect(applyTlsProbeResults(tx, [])).resolves.toEqual({
      applied: [],
      missing: [],
    });
    expect(calls).toHaveLength(0);
  });
});
