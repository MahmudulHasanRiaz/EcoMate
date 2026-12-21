import type { PlatformTx } from '../database';
import {
  acceptPlatformUserInvite,
  createPlatformUserInvite,
  insertPlatformUser,
  readPlatformInviteForAccept,
} from './users.secrets.drizzle';

/**
 * Fake-tx spec for users.secrets: Better Auth owns passwords;
 * pins no local credential column, write-only invite tokenHash,
 * exactly-once invite claim, and Conflict/400 parity.
 */

interface CapturedCall {
  text: string;
  params: unknown[];
}

function fakeTx(
  responses: Array<Array<Record<string, unknown>> | Error>,
) {
  const calls: CapturedCall[] = [];
  const queue = [...responses];
  const tx = {
    query: async (text: string, params: readonly unknown[] = []) => {
      calls.push({ text, params: [...params] });
      const next = queue.shift() ?? [];
      if (next instanceof Error) throw next;
      return next;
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
  updatedAt: '2026-12-01 00:00:00.000',
};

describe('users.secrets insertPlatformUser', () => {
  it('inserts with the Better Auth id and no credential column, returns the safe row', async () => {
    const { tx, calls } = fakeTx([[RAW_USER]]);
    const user = await insertPlatformUser(tx, {
      id: 'u-1',
      email: 'op@example.com',
      name: 'Op',
      role: 'SUPPORT',
    });
    expect(user).toMatchObject({ id: 'u-1', role: 'SUPPORT' });
    expect(calls[0].text).not.toContain('passwordHash');
    expect(calls[0].params[0]).toBe('u-1');
  });

  it('maps 23505 to the email Conflict', async () => {
    const err = Object.assign(new Error('duplicate'), { code: '23505' });
    const { tx } = fakeTx([err]);
    await expect(
      insertPlatformUser(tx, {
        id: 'u-1',
        email: 'op@example.com',
        name: 'Op',
        role: 'SUPPORT',
        }),
    ).rejects.toThrow('A platform user with this email exists');
  });
});

describe('users.secrets createPlatformUserInvite', () => {
  it('conflicts when the email already has a user, writes nothing', async () => {
    const { tx, calls } = fakeTx([[{ id: 'u-1' }]]);
    await expect(
      createPlatformUserInvite(tx, {
        email: 'op@example.com',
        name: 'Op',
        role: 'SUPPORT',
        tokenHash: 'token-hash',
        expiresAt: new Date('2026-12-20T00:00:00Z'),
        createdById: 'admin-1',
      }),
    ).rejects.toThrow('A platform user with this email exists');
    expect(calls).toHaveLength(1);
  });

  it('replaces pending invite, binds tokenHash write-only', async () => {
    const { tx, calls } = fakeTx([
      [],
      [],
      [
        {
          id: 'inv-1',
          email: 'op@example.com',
          name: 'Op',
          role: 'SUPPORT',
          expiresAt: '2026-12-20 00:00:00.000',
        },
      ],
    ]);
    const invite = await createPlatformUserInvite(tx, {
      email: 'op@example.com',
      name: 'Op',
      role: 'SUPPORT',
      tokenHash: 'token-hash',
      expiresAt: new Date('2026-12-20T00:00:00Z'),
      createdById: 'admin-1',
    });
    expect(invite.id).toBe('inv-1');
    expect(calls[1].text).toContain('DELETE FROM "PlatformUserInvite"');
    expect(calls[1].text).toContain('"usedAt" IS NULL');
    expect(calls[2].text.split('RETURNING')[1]).not.toContain('tokenHash');
    expect(JSON.stringify(invite)).not.toContain('token-hash');
  });
});

describe('users.secrets invite accept', () => {
  it('decision read binds tokenHash in WHERE only, never selects it', async () => {
    const { tx, calls } = fakeTx([
      [
        {
          email: 'op@example.com',
          name: 'Op',
          role: 'SUPPORT',
          expiresAt: '2026-12-20 00:00:00.000',
          used: false,
        },
      ],
      [],
    ]);
    const row = await readPlatformInviteForAccept(tx, 'token-hash');
    expect(row).toMatchObject({ email: 'op@example.com', userExists: false });
    expect(calls[0].text).toContain('WHERE "tokenHash" = $1');
    expect(calls[0].text.split('FROM')[0]).not.toContain('tokenHash');
  });

  it('claim is conditional on unused + unexpired, then inserts the user', async () => {
    const { tx, calls } = fakeTx([
      [{ email: 'op@example.com', role: 'SUPPORT' }],
      [RAW_USER],
    ]);
    const user = await acceptPlatformUserInvite(tx, {
      tokenHash: 'token-hash',
      name: 'Op',
    });
    expect(user.id).toBe('u-1');
    expect(calls[0].text).toContain('"usedAt" IS NULL');
    expect(calls[0].text).toContain('"expiresAt" > $2');
    expect(calls[0].text.split('RETURNING')[1]).not.toContain('tokenHash');
  });

  it('claim loser gets the non-leaking 400 and creates no user', async () => {
    const { tx, calls } = fakeTx([[]]);
    await expect(
      acceptPlatformUserInvite(tx, {
        tokenHash: 'token-hash',
        name: 'Op',
        }),
    ).rejects.toThrow('Invalid or expired invite');
    expect(calls).toHaveLength(1);
  });
});
