import type { PlatformTx } from '../database';
import {
  BackupCodesAlreadyPresentedError,
  markBackupCodesPresentedRow,
  updatePlatformUserAvatar,
} from './auth.writes.drizzle';

/**
 * Fake-tx spec for auth.writes (P5-D): avatar only — pins guard
 * order/messages, presence-only pre-read and no password/MFA/
 * session column ever selected.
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

const RAW_ME = {
  id: 'u-1',
  email: 'op@example.com',
  name: 'Op',
  role: 'READONLY',
  status: 'ACTIVE',
  avatarKey: 'avatars/u-1.png',
  lastLoginAt: '2026-12-01 00:00:00.000',
  mfaEnabled: false,
};

describe('auth.writes updatePlatformUserAvatar', () => {
  it('sets avatar from asset objectKey and returns the /me shape', async () => {
    const { tx, calls } = fakeTx([
      [{ avatarSet: false }],
      [{ objectKey: 'avatars/u-1.png', mimeType: 'image/png' }],
      [RAW_ME],
    ]);
    const result = await updatePlatformUserAvatar(tx, {
      userId: 'u-1',
      avatarAssetId: 'asset-1',
    });
    expect(result.me).toMatchObject({
      id: 'u-1',
      avatarKey: 'avatars/u-1.png',
      mfaEnabled: false,
      mfaRequired: false,
    });
    expect(result.me.lastLoginAt).toBeInstanceOf(Date);
    expect(result.beforeAvatarSet).toBe(false);
    expect(result.afterAvatarSet).toBe(true);
    expect(calls[0].text).toContain('("avatarKey" IS NOT NULL)');
    expect(calls[2].params[1]).toBe('avatars/u-1.png');
    for (const call of calls) {
      expect(call.text).not.toMatch(
        /passwordHash|mfaSecret|mfaPendingSecret|mfaRecoveryCodes|tokenHash|failedLoginCount|lockedUntil/,
      );
    }
  });

  it('clears avatar with null without touching MediaAsset', async () => {
    const { tx, calls } = fakeTx([
      [{ avatarSet: true }],
      [{ ...RAW_ME, avatarKey: null }],
    ]);
    const result = await updatePlatformUserAvatar(tx, {
      userId: 'u-1',
      avatarAssetId: null,
    });
    expect(result.beforeAvatarSet).toBe(true);
    expect(result.afterAvatarSet).toBe(false);
    expect(calls).toHaveLength(2);
    expect(calls[1].params[1]).toBeNull();
  });

  it('401s a missing account, 404s a missing asset, 400s non-image', async () => {
    await expect(
      updatePlatformUserAvatar(fakeTx([[]]).tx, {
        userId: 'nope',
        avatarAssetId: null,
      }),
    ).rejects.toThrow('Platform account not found');
    await expect(
      updatePlatformUserAvatar(fakeTx([[{ avatarSet: false }], []]).tx, {
        userId: 'u-1',
        avatarAssetId: 'nope',
      }),
    ).rejects.toThrow('Media asset not found');
    await expect(
      updatePlatformUserAvatar(
        fakeTx([
          [{ avatarSet: false }],
          [{ objectKey: 'x.pdf', mimeType: 'application/pdf' }],
        ]).tx,
        { userId: 'u-1', avatarAssetId: 'asset-1' },
      ),
    ).rejects.toThrow('Avatar must be an image');
  });
});

describe('auth.writes markBackupCodesPresentedRow (P10-C)', () => {
  const action = 'auth.mfa.backup-codes.presented';

  it('locks, proves absence, returns presentedAt; no secret columns', async () => {
    const { tx, calls } = fakeTx([[], []]);
    const result = await markBackupCodesPresentedRow(tx, {
      userId: 'u-1',
      action,
      presentedAt: '2026-12-17T00:00:00.000Z',
    });
    expect(result).toEqual({
      presented: true,
      presentedAt: '2026-12-17T00:00:00.000Z',
    });
    expect(calls[0].text).toContain('pg_advisory_xact_lock');
    expect(calls[0].params).toEqual([`${action}:u-1`]);
    for (const call of calls) {
      expect(call.text).not.toMatch(
        /passwordHash|mfaSecret|mfaPendingSecret|mfaRecoveryCodes|tokenHash/,
      );
    }
  });

  it('throws sentinel with original timestamp when marker exists', async () => {
    // Stored after.presentedAt (what the first call returned) wins
    // over the audit row's later DB-default createdAt — returning
    // createdAt made a re-fire disagree with the first call.
    const { tx, calls } = fakeTx([
      [],
      [
        {
          createdAt: '2026-12-10 08:30:00.042',
          presentedAt: '2026-12-10T08:30:00.000Z',
        },
      ],
    ]);
    const err = await markBackupCodesPresentedRow(tx, {
      userId: 'u-1',
      action,
      presentedAt: '2026-12-17T00:00:00.000Z',
    }).catch((e) => e);
    expect(err).toBeInstanceOf(BackupCodesAlreadyPresentedError);
    expect(err.presentedAt).toBe('2026-12-10T08:30:00.000Z');
    expect(calls[1].text).toContain('("after"->>\'presentedAt\')');
  });

  it('sentinel falls back to createdAt without a stored presentedAt', async () => {
    const { tx } = fakeTx([
      [],
      [{ createdAt: '2026-12-10 08:30:00.000', presentedAt: null }],
    ]);
    const err = await markBackupCodesPresentedRow(tx, {
      userId: 'u-1',
      action,
      presentedAt: '2026-12-17T00:00:00.000Z',
    }).catch((e) => e);
    expect(err.presentedAt).toBe('2026-12-10T08:30:00.000Z');
  });
});
