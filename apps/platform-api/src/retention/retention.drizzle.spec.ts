import type { PlatformTx } from '../database';
import { tenantRetentionData } from './retention.drizzle';

/**
 * Fake-tx spec for retention.reads (P3-B): subscription
 * planVersion limits win over tenant planVersion (service
 * resolution parity), missing tenant -> null, only consumed
 * columns selected.
 */

function fakeTx(responses: Array<Array<Record<string, unknown>>>) {
  const calls: Array<{ text: string; params: unknown[] }> = [];
  const queue = [...responses];
  const tx = {
    query: async (text: string, params: readonly unknown[] = []) => {
      calls.push({ text, params: [...params] });
      return queue.shift() ?? [];
    },
  };
  return { tx: tx as unknown as PlatformTx, calls };
}

describe('retention.drizzle (retention.reads)', () => {
  it('subscription limits win over tenant plan limits', async () => {
    const { tx, calls } = fakeTx([
      [
        {
          id: 't1',
          mediaRetentionDays: 90,
          spv_id: 'pv2',
          spv_limits: '{"mediaRetentionDays":60}',
          pv_id: 'pv1',
          pv_limits: { mediaRetentionDays: 45 },
        },
      ],
    ]);
    await expect(tenantRetentionData(tx, 't1')).resolves.toEqual({
      id: 't1',
      mediaRetentionDays: 90,
      planLimits: { mediaRetentionDays: 60 },
    });
    expect(calls[0].params).toEqual(['t1']);
    expect(calls[0].text).not.toMatch(/ownerEmail|passwordHash/);
  });

  it('falls back to tenant planVersion without subscription', async () => {
    const { tx } = fakeTx([
      [
        {
          id: 't1',
          mediaRetentionDays: null,
          spv_id: null,
          spv_limits: null,
          pv_id: 'pv1',
          pv_limits: { mediaRetentionDays: 45 },
        },
      ],
    ]);
    const found = await tenantRetentionData(tx, 't1');
    expect(found?.planLimits).toEqual({ mediaRetentionDays: 45 });
  });

  it('no plan at all -> planLimits null; missing tenant -> null', async () => {
    const { tx } = fakeTx([
      [
        {
          id: 't1',
          mediaRetentionDays: null,
          spv_id: null,
          spv_limits: null,
          pv_id: null,
          pv_limits: null,
        },
      ],
      [],
    ]);
    await expect(tenantRetentionData(tx, 't1')).resolves.toMatchObject({
      planLimits: null,
    });
    await expect(tenantRetentionData(tx, 'x')).resolves.toBeNull();
  });
});
