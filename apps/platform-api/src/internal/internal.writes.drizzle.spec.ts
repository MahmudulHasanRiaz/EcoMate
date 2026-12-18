import type { PlatformTx } from '../database';
import {
  claimInboxBinding,
  releaseInboxBinding,
} from './internal.writes.drizzle';

/**
 * Fake-tx spec for internal.writes (P5-D): claim insert/conflict/
 * re-claim/409 branches and owner-scoped release.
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

const RAW = {
  id: 'b-1',
  channel: 'messenger',
  externalAccountId: 'page-1',
  tenantId: 't-1',
  connectionId: 'conn-1',
  status: 'ACTIVE',
};

const INPUT = {
  channel: 'messenger',
  externalAccountId: 'page-1',
  tenantId: 't-1',
  connectionId: 'conn-1',
};

describe('internal.writes claimInboxBinding', () => {
  it('inserts a fresh binding via ON CONFLICT DO NOTHING', async () => {
    const { tx, calls } = fakeTx([[RAW]]);
    const result = await claimInboxBinding(tx, INPUT);
    expect(result.created).toBe(true);
    expect(result.binding).toEqual({
      channel: 'messenger',
      externalAccountId: 'page-1',
      tenantId: 't-1',
      connectionId: 'conn-1',
      status: 'ACTIVE',
    });
    expect(calls[0].text).toContain(
      'ON CONFLICT (channel, "externalAccountId") DO NOTHING',
    );
    expect(calls).toHaveLength(1);
  });

  it('same-tenant re-claim refreshes connectionId and reactivates', async () => {
    const { tx, calls } = fakeTx([
      [],
      [{ ...RAW, connectionId: 'old', status: 'DISCONNECTED' }],
      [{ ...RAW, connectionId: 'conn-2' }],
    ]);
    const result = await claimInboxBinding(tx, {
      ...INPUT,
      connectionId: 'conn-2',
    });
    expect(result.created).toBe(false);
    expect(result.binding.connectionId).toBe('conn-2');
    expect(calls[1].text).toContain('FOR UPDATE');
    expect(calls[2].text).toContain("status = 'ACTIVE'");
  });

  it('other-tenant binding 409s with the generic message', async () => {
    const { tx } = fakeTx([[], [{ ...RAW, tenantId: 't-other' }]]);
    await expect(claimInboxBinding(tx, INPUT)).rejects.toThrow(
      'This account is already connected to another store',
    );
  });
});

describe('internal.writes releaseInboxBinding', () => {
  it('owner-scoped delete returns the id', async () => {
    const { tx, calls } = fakeTx([[{ id: 'b-1' }]]);
    await expect(releaseInboxBinding(tx, INPUT)).resolves.toEqual({
      id: 'b-1',
    });
    expect(calls[0].text).toContain('"tenantId" = $3');
  });

  it('0 rows 404s (unbound or other tenant)', async () => {
    const { tx } = fakeTx([[]]);
    await expect(releaseInboxBinding(tx, INPUT)).rejects.toThrow(
      'Inbox binding not found',
    );
  });
});
