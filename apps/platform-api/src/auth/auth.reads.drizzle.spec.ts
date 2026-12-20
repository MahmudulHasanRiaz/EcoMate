import type { PlatformTx } from '../database';
import {
  backupCodesPresentedRow,
  mfaStatusRow,
  platformMeRow,
} from './auth.reads.drizzle';

/**
 * Fake-tx spec for auth.reads (P10-C): pins shapes/messages and
 * the secret-absence rule — no password/MFA-secret/recovery-value/
 * tokenHash column may appear in any SQL text; MFA is presence,
 * recovery codes are cardinality only.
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
  it('returns the /me shape with MFA presence, no secret columns', async () => {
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
          mfaEnabled: true,
        },
      ],
    ]);
    const row = await platformMeRow(tx, 'u-1');
    expect(row).toMatchObject({
      id: 'u-1',
      role: 'SUPERADMIN',
      mfaEnabled: true,
      mfaRequired: true,
    });
    expect(row.lastLoginAt).toBeInstanceOf(Date);
    expect(calls[0].text).toContain('("mfaEnabledAt" IS NOT NULL)');
    expect(calls[0].text).not.toMatch(SECRET_COLUMNS);
    expect(calls[0].text).not.toContain('mfaRecoveryCodes');
  });

  it('401s a missing account', async () => {
    await expect(platformMeRow(fakeTx([[]]).tx, 'nope')).rejects.toThrow(
      'Platform account not found',
    );
  });
});

describe('auth.reads mfaStatusRow', () => {
  it('returns presence + cardinality count only', async () => {
    const { tx, calls } = fakeTx([
      [
        {
          role: 'BILLING',
          status: 'ACTIVE',
          mfaEnabled: true,
          recoveryCount: 7,
        },
      ],
    ]);
    await expect(mfaStatusRow(tx, 'u-1')).resolves.toEqual({
      enabled: true,
      required: false,
      recoveryCodesRemaining: 7,
    });
    expect(calls[0].text).toContain('cardinality("mfaRecoveryCodes")');
    expect(calls[0].text).not.toMatch(SECRET_COLUMNS);
    // The array column itself is never selected as a value.
    expect(calls[0].text).not.toMatch(/SELECT[^]*"mfaRecoveryCodes"\s*,/);
  });

  it('401s missing and DISABLED accounts (loadUser parity)', async () => {
    await expect(mfaStatusRow(fakeTx([[]]).tx, 'nope')).rejects.toThrow(
      'Platform account is not active',
    );
    const { tx } = fakeTx([
      [
        {
          role: 'SUPERADMIN',
          status: 'DISABLED',
          mfaEnabled: false,
          recoveryCount: 0,
        },
      ],
    ]);
    await expect(mfaStatusRow(tx, 'u-1')).rejects.toThrow(
      'Platform account is not active',
    );
  });
});

describe('auth.reads backupCodesPresentedRow', () => {
  it('returns earliest marker timestamp / not-presented', async () => {
    const action = 'auth.mfa.backup-codes.presented';
    // Stored after.presentedAt wins over the later DB-default
    // createdAt (the timestamp the marking call returned).
    const hit = fakeTx([
      [
        {
          createdAt: '2026-12-10 08:30:00.042',
          presentedAt: '2026-12-10T08:30:00.000Z',
        },
      ],
    ]);
    await expect(
      backupCodesPresentedRow(hit.tx, 'u-1', action),
    ).resolves.toEqual({
      presented: true,
      presentedAt: '2026-12-10T08:30:00.000Z',
    });
    expect(hit.calls[0].text).toContain('("after"->>\'presentedAt\')');
    expect(hit.calls[0].params).toEqual(['u-1', action]);
    expect(hit.calls[0].text).not.toMatch(SECRET_COLUMNS);
    await expect(
      backupCodesPresentedRow(fakeTx([[]]).tx, 'u-1', action),
    ).resolves.toEqual({ presented: false, presentedAt: null });
  });
});
