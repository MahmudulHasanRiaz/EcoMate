import type { PlatformTx } from '../database';
import { listDispatchesForLead } from './ad-dispatch.drizzle';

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

describe('ad-dispatch.drizzle listForLead', () => {
  it('missing lead -> null, dispatch query never runs', async () => {
    const { tx, calls } = fakeTx([[]]);
    await expect(listDispatchesForLead(tx, 'lead-x')).resolves.toBeNull();
    expect(calls).toHaveLength(1);
    expect(calls[0].text).toContain('SELECT id FROM "Lead"');
  });

  it('full row shape, dates UTC, createdAt+id order', async () => {
    const { tx, calls } = fakeTx([
      [{ id: 'lead-1' }],
      [
        {
          id: 'd1',
          leadId: 'lead-1',
          platform: 'meta',
          eventName: 'Lead',
          status: 'failed',
          attempts: 6,
          lastError: 'boom',
          nextRetryAt: null,
          sentAt: null,
          createdAt: '2026-12-17 09:00:00.000',
          updatedAt: '2026-12-17 10:00:00.000',
        },
      ],
    ]);
    const rows = await listDispatchesForLead(tx, 'lead-1');
    expect(rows?.[0].createdAt.toISOString()).toBe('2026-12-17T09:00:00.000Z');
    expect(rows?.[0].attempts).toBe(6);
    expect(calls[1].text).toContain('ORDER BY "createdAt" ASC, id ASC');
    expect(calls[1].params).toEqual(['lead-1']);
  });
});
