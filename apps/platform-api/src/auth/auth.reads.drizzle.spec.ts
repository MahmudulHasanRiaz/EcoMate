import type { PlatformTx } from '../database';
import { platformMeRow } from './auth.reads.drizzle';

/**
 * Fake-tx spec for auth.reads: pins /me shape/message and the
 * secret-absence rule — no legacy credential/MFA column may appear
 * in SQL text (Better Auth owns MFA state).
 */

const SECRET_COLUMNS =
  /passwordHash|mfaSecret|mfaPendingSecret|tokenHash|failedLoginCount|lockedUntil/;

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

describe('auth.reads platformMeRow', () => {
  it('returns the /me shape, MFA false until BA session fills it, no secret columns', async () => {
    const { tx, calls } = fakeTx([
      [
        {
          id: 'u-1',
          email: 'op@example.com',
          name: 'Op',
          role: 'SUPERADMIN',
          status: 'ACTIVE',
          avatarKey: null,
          lastLoginAt: '2026-12-01 00:00:00.000',
        },
      ],
    ]);
    const row = await platformMeRow(tx, 'u-1');
    expect(row).toMatchObject({
      id: 'u-1',
      role: 'SUPERADMIN',
      mfaEnabled: false,
      mfaRequired: true,
    });
    expect(row.lastLoginAt).toBeInstanceOf(Date);
    expect(calls[0].text).not.toContain('mfaEnabledAt');
    expect(calls[0].text).not.toMatch(SECRET_COLUMNS);
    expect(calls[0].text).not.toContain('mfaRecoveryCodes');
  });

  it('401s a missing account', async () => {
    await expect(platformMeRow(fakeTx([[]]).tx, 'nope')).rejects.toThrow(
      'Platform account not found',
    );
  });
});

