import type { PlatformTx } from '../database';
import {
  revokePlatformSessionFamily,
  revokePlatformUserInvite,
  updatePlatformUser,
} from './users.writes.drizzle';

/**
 * Fake-tx spec for users.writes (P5-D): pins guard order/messages,
 * safe-column pre-reads (never password/MFA/tokenHash), enum casts
 * and updatedAt binding. Real-DB proof: users.writes.golden.spec.ts.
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

const RAW_USER = {
  id: 'u-1',
  email: 'op@example.com',
  name: 'Op',
  role: 'SUPPORT',
  status: 'ACTIVE',
  avatarKey: null,
  lastLoginAt: null,
  createdAt: '2026-12-01 00:00:00.000',
  updatedAt: '2026-12-02 00:00:00.000',
};

describe('users.writes updatePlatformUser', () => {
  it('updates name/role/status with enum casts, returns safe row + before', async () => {
    const { tx, calls } = fakeTx([
      [{ name: 'Old', role: 'READONLY', status: 'ACTIVE' }],
      [RAW_USER],
    ]);
    const result = await updatePlatformUser(tx, {
      id: 'u-1',
      actorId: 'admin-1',
      name: 'Op',
      role: 'SUPPORT',
      status: 'ACTIVE',
    });
    expect(result.user).toMatchObject({ id: 'u-1', role: 'SUPPORT' });
    expect(result.user.createdAt).toBeInstanceOf(Date);
    expect(result.before).toEqual({
      name: 'Old',
      role: 'READONLY',
      status: 'ACTIVE',
    });
    expect(result.roleChanged).toBe(true);
    expect(result.statusChanged).toBe(false);
    expect(calls[0].text).toContain('FOR UPDATE');
    expect(calls[1].text).toContain('role = $3::"PlatformUserRole"');
    expect(calls[1].text).toContain('status = $4::"PlatformUserStatus"');
    expect(calls[1].text).toContain('"updatedAt" = $5');
    for (const call of calls) {
      expect(call.text).not.toMatch(
        /passwordHash|mfaSecret|mfaPendingSecret|mfaRecoveryCodes|tokenHash/,
      );
    }
  });

  it('404s a missing user before any write', async () => {
    const { tx, calls } = fakeTx([[]]);
    await expect(
      updatePlatformUser(tx, { id: 'nope', actorId: 'a', name: 'X' }),
    ).rejects.toThrow('Platform user not found');
    expect(calls).toHaveLength(1);
  });

  it('refuses self role/status change', async () => {
    const { tx } = fakeTx([
      [{ name: 'Me', role: 'SUPERADMIN', status: 'ACTIVE' }],
    ]);
    await expect(
      updatePlatformUser(tx, {
        id: 'u-1',
        actorId: 'u-1',
        role: 'SUPPORT',
      }),
    ).rejects.toThrow('You cannot change your own role or status');
  });

  it('409s demoting the last active superadmin (count in-tx)', async () => {
    const { tx, calls } = fakeTx([
      [{ name: 'Boss', role: 'SUPERADMIN', status: 'ACTIVE' }],
      [{ total: '0' }],
    ]);
    await expect(
      updatePlatformUser(tx, {
        id: 'u-1',
        actorId: 'admin-1',
        role: 'SUPPORT',
      }),
    ).rejects.toThrow('Cannot remove the last active superadmin');
    expect(calls[1].text).toContain('count(*)');
    expect(calls).toHaveLength(2);
  });

  it('empty-data update still bumps updatedAt only', async () => {
    const { tx, calls } = fakeTx([
      [{ name: 'Op', role: 'SUPPORT', status: 'ACTIVE' }],
      [RAW_USER],
    ]);
    await updatePlatformUser(tx, { id: 'u-1', actorId: 'admin-1' });
    expect(calls[1].text).toContain('SET "updatedAt" = $2');
    expect(calls[1].params).toHaveLength(2);
  });
});

describe('users.writes revokePlatformUserInvite', () => {
  it('deletes and returns email/role before, never tokenHash', async () => {
    const { tx, calls } = fakeTx([
      [{ email: 'inv@example.com', role: 'BILLING' }],
      [{ id: 'inv-1' }],
    ]);
    const result = await revokePlatformUserInvite(tx, 'inv-1');
    expect(result.before).toEqual({
      email: 'inv@example.com',
      role: 'BILLING',
    });
    expect(calls[1].text).toContain('DELETE FROM "PlatformUserInvite"');
    for (const call of calls) expect(call.text).not.toContain('tokenHash');
  });

  it('404s a missing invite', async () => {
    const { tx } = fakeTx([[]]);
    await expect(revokePlatformUserInvite(tx, 'nope')).rejects.toThrow(
      'Invite not found',
    );
  });
});

describe('users.writes revokePlatformSessionFamily (P10-C)', () => {
  it('revokes live family rows, returns count, never tokenHash', async () => {
    const { tx, calls } = fakeTx([
      [{ id: 'u-1' }],
      [{ id: 'tok-2' }],
      [{ id: 'tok-2' }, { id: 'tok-3' }],
    ]);
    const result = await revokePlatformSessionFamily(tx, {
      userId: 'u-1',
      familyId: 'family-a',
    });
    expect(result).toEqual({ revokedCount: 2 });
    expect(calls[2].text).toContain('"revokedAt" IS NULL');
    expect(calls[2].params.slice(0, 2)).toEqual(['u-1', 'family-a']);
    for (const call of calls) {
      expect(call.text).not.toMatch(
        /tokenHash|passwordHash|mfaSecret|mfaPendingSecret|mfaRecoveryCodes/,
      );
    }
  });

  it('already-revoked family = count 0 (idempotent)', async () => {
    const { tx } = fakeTx([[{ id: 'u-1' }], [{ id: 'tok-1' }], []]);
    await expect(
      revokePlatformSessionFamily(tx, { userId: 'u-1', familyId: 'f' }),
    ).resolves.toEqual({ revokedCount: 0 });
  });

  it('404s unknown user then unknown family, in order', async () => {
    await expect(
      revokePlatformSessionFamily(fakeTx([[]]).tx, {
        userId: 'nope',
        familyId: 'f',
      }),
    ).rejects.toThrow('Platform user not found');
    await expect(
      revokePlatformSessionFamily(fakeTx([[{ id: 'u-1' }], []]).tx, {
        userId: 'u-1',
        familyId: 'nope',
      }),
    ).rejects.toThrow('Session not found');
  });
});
