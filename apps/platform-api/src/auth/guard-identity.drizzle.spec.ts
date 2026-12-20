import {
  guardIdentityRow,
  loadGuardIdentity,
} from './guard-identity.drizzle';
import type { PlatformTx } from '../database';

/**
 * P12-D guard identity proof (unit): flag OFF = undefined (Prisma
 * leg), flag ON = safe-columns row only, secret columns never in
 * SQL text, missing user = null (Prisma findUnique parity).
 */

const USER = '11111111-1111-4111-8111-111111111111';

function fakeTx(rows: Record<string, unknown>[]) {
  const calls: { text: string; params?: readonly unknown[] }[] = [];
  const tx = {
    async query(text: string, params?: readonly unknown[]) {
      calls.push({ text, params });
      return rows;
    },
  } as unknown as PlatformTx;
  return { tx, calls };
}

describe('guardIdentityRow', () => {
  it('selects safe columns only; secrets absent from SQL', async () => {
    const { tx, calls } = fakeTx([
      {
        id: USER,
        email: 'op@example.com',
        name: 'Op',
        role: 'BILLING',
        status: 'ACTIVE',
      },
    ]);
    const row = await guardIdentityRow(tx, USER);
    expect(row).toEqual({
      id: USER,
      email: 'op@example.com',
      name: 'Op',
      role: 'BILLING',
      status: 'ACTIVE',
    });
    const sql = calls[0].text;
    for (const secret of [
      'passwordHash',
      'mfaSecret',
      'mfaPendingSecret',
      'mfaRecoveryCodes',
      'tokenHash',
    ]) {
      expect(sql).not.toContain(secret);
    }
    expect(calls[0].params).toEqual([USER]);
  });

  it('missing user -> null (findUnique parity)', async () => {
    const { tx } = fakeTx([]);
    await expect(guardIdentityRow(tx, USER)).resolves.toBeNull();
  });
});

describe('loadGuardIdentity', () => {
  it('flag OFF / deps absent -> undefined (guard runs Prisma)', async () => {
    await expect(
      loadGuardIdentity({}, 'auth-guard-legacy', USER),
    ).resolves.toBeUndefined();
    const off = {
      platformDb: { withPlatform: jest.fn() } as never,
      closureFlags: { isEnabled: () => false } as never,
    };
    await expect(
      loadGuardIdentity(off, 'auth-guard-central', USER),
    ).resolves.toBeUndefined();
    expect(
      (off.platformDb as { withPlatform: jest.Mock }).withPlatform,
    ).not.toHaveBeenCalled();
  });

  it('flag ON mints auth.identity.read system ctx for the exact guard job', async () => {
    const seen: { purpose?: string; identity?: unknown } = {};
    const deps = {
      platformDb: {
        withPlatform: async (ctx: never, fn: never) => {
          seen.purpose = (ctx as { purpose: string }).purpose;
          seen.identity = (ctx as { identity: unknown }).identity;
          const { tx } = fakeTx([
            {
              id: USER,
              email: 'op@example.com',
              name: 'Op',
              role: 'SUPERADMIN',
              status: 'DISABLED',
            },
          ]);
          return (fn as (t: PlatformTx) => Promise<unknown>)(tx);
        },
      } as never,
      closureFlags: { isEnabled: () => true } as never,
    };
    const row = await loadGuardIdentity(deps, 'auth-guard-mfa-pending', USER);
    expect(row?.status).toBe('DISABLED');
    expect(seen.purpose).toBe('auth.identity.read');
    expect(seen.identity).toEqual({
      kind: 'system',
      job: 'auth-guard-mfa-pending',
    });
  });
});
