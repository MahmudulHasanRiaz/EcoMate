import type { PlatformTx } from '../database';
import {
  SessionNoopError,
  SessionRotateLostError,
  changePasswordRow,
  credentialByEmail,
  credentialById,
  logoutTokenRow,
  ownCredentialById,
  recordFailedLoginRow,
  recordLoginSuccessRow,
  revokeSessionFamilyRow,
  rotateSessionRow,
  sessionByTokenHash,
} from './auth.secret.drizzle';

/**
 * Fake-tx spec for auth.secret (P12-A): pins the secret rules —
 * tokenHash is a WHERE/INSERT bind only (never in a SELECT list
 * or RETURNING), MFA secret columns are never referenced,
 * passwordHash is selected only by credential reads and bound
 * only as a write value, rotation/logout are conditional
 * (revokedAt IS NULL) with sentinel exactly-once/no-op
 * semantics, and operator=self is enforced against the
 * app.operator_id GUC. Real-DB proof is the golden spec.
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

const NOW = new Date('2026-12-17T12:00:00.000Z');
const TOKEN = {
  id: 'tok-2',
  userId: 'u-1',
  tokenHash: 'HASH-BIND-ONLY',
  familyId: 'fam-1',
  expiresAt: new Date('2026-12-24T12:00:00.000Z'),
  userAgent: 'ua',
  ipAddress: '127.0.0.1',
  lastUsedAt: NOW,
};

function expectNoMfaSecrets(calls: CapturedCall[]) {
  for (const call of calls) {
    expect(call.text).not.toMatch(
      /mfaSecret|mfaPendingSecret|mfaRecoveryCodes/,
    );
  }
}

function expectTokenHashBindOnly(calls: CapturedCall[]) {
  for (const call of calls) {
    const selectList = call.text.split(/FROM|RETURNING/i)[0];
    if (/^\s*SELECT/i.test(call.text)) {
      expect(selectList).not.toContain('tokenHash');
    }
    const returning = call.text.split(/RETURNING/i)[1];
    if (returning) expect(returning).not.toContain('tokenHash');
  }
}

describe('auth.secret credential reads', () => {
  const row = {
    id: 'u-1',
    email: 'op@example.com',
    name: 'Op',
    role: 'SUPPORT',
    status: 'ACTIVE',
    avatarKey: null,
    mfaEnabled: true,
    failedLoginCount: 2,
    lockedUntil: null,
    passwordHash: 'PW-HASH',
  };

  it('by email selects passwordHash + MFA presence only', async () => {
    const { tx, calls } = fakeTx([[row]]);
    const result = await credentialByEmail(tx, 'op@example.com');
    expect(result).toMatchObject({
      id: 'u-1',
      passwordHash: 'PW-HASH',
      mfaEnabled: true,
      failedLoginCount: 2,
    });
    expect(calls[0].text).toContain('("mfaEnabledAt" IS NOT NULL)');
    expect(calls[0].params).toEqual(['op@example.com']);
    expectNoMfaSecrets(calls);
    expectTokenHashBindOnly(calls);
  });

  it('by id without hash never selects passwordHash', async () => {
    const { tx, calls } = fakeTx([[{ ...row, passwordHash: undefined }]]);
    const result = await credentialById(tx, 'u-1', false);
    expect(result?.passwordHash).toBeNull();
    expect(calls[0].text).not.toContain('passwordHash');
  });

  it('own credential enforces operator=self via the GUC', async () => {
    const { tx, calls } = fakeTx([[row]]);
    await ownCredentialById(tx, 'u-1', true);
    expect(calls[0].text).toContain(
      "id::text = current_setting('app.operator_id', true)",
    );
    expectNoMfaSecrets(calls);
  });
});

describe('auth.secret login writes', () => {
  it('failed login increments atomically and locks at threshold', async () => {
    const { tx, calls } = fakeTx([[{ failedLoginCount: 5 }], []]);
    const result = await recordFailedLoginRow(tx, {
      userId: 'u-1',
      now: NOW,
      lockoutMinutesFor: (n) => (n >= 5 ? 5 : 0),
    });
    expect(result.failedLoginCount).toBe(5);
    expect(result.lockedUntil?.toISOString()).toBe(
      '2026-12-17T12:05:00.000Z',
    );
    expect(calls[0].text).toContain(
      '"failedLoginCount" = "failedLoginCount" + 1',
    );
    expectNoMfaSecrets(calls);
  });

  it('login success resets counters and inserts token bind-only', async () => {
    const { tx, calls } = fakeTx([[{ id: 'u-1' }], []]);
    const result = await recordLoginSuccessRow(tx, {
      userId: 'u-1',
      now: NOW,
      token: TOKEN,
    });
    expect(result).toEqual({ familyId: 'fam-1' });
    expect(JSON.stringify(result)).not.toContain('HASH-BIND-ONLY');
    expect(calls[1].text).toContain('INSERT INTO "PlatformRefreshToken"');
    expect(calls[1].params).toContain('HASH-BIND-ONLY');
    expectTokenHashBindOnly(calls);
    expectNoMfaSecrets(calls);
  });
});

describe('auth.secret session legs', () => {
  it('session read binds tokenHash in WHERE, never selects it', async () => {
    const { tx, calls } = fakeTx([
      [
        {
          tokenId: 'tok-1',
          userId: 'u-1',
          familyId: 'fam-1',
          expiresAt: '2026-12-24 12:00:00.000',
          revokedAt: null,
          userAgent: 'ua',
          ipAddress: null,
          uId: 'u-1',
          uEmail: 'op@example.com',
          uName: 'Op',
          uRole: 'SUPPORT',
          uStatus: 'ACTIVE',
          uAvatarKey: null,
        },
      ],
    ]);
    const row = await sessionByTokenHash(tx, 'HASH-BIND-ONLY');
    expect(row?.tokenId).toBe('tok-1');
    expect(JSON.stringify(row)).not.toContain('HASH-BIND-ONLY');
    expect(calls[0].text).toContain('WHERE t."tokenHash" = $1');
    expectTokenHashBindOnly(calls);
    expectNoMfaSecrets(calls);
  });

  it('rotate is conditional; a lost race throws the sentinel', async () => {
    const win = fakeTx([[{ id: 'tok-1' }], []]);
    await expect(
      rotateSessionRow(win.tx, {
        tokenId: 'tok-1',
        userId: 'u-1',
        now: NOW,
        token: TOKEN,
      }),
    ).resolves.toEqual({ familyId: 'fam-1', rotatedCount: 1 });
    expect(win.calls[0].text).toContain('"revokedAt" IS NULL');
    expectTokenHashBindOnly(win.calls);

    const lost = fakeTx([[]]);
    await expect(
      rotateSessionRow(lost.tx, {
        tokenId: 'tok-1',
        userId: 'u-1',
        now: NOW,
        token: TOKEN,
      }),
    ).rejects.toBeInstanceOf(SessionRotateLostError);
    // No insert attempted after a lost conditional revoke.
    expect(lost.calls).toHaveLength(1);
  });

  it('logout binds tokenHash in WHERE; no match is a no-op sentinel', async () => {
    const hit = fakeTx([[{ id: 'tok-1', userId: 'u-1', familyId: 'fam-1' }]]);
    await expect(
      logoutTokenRow(hit.tx, { tokenHash: 'HASH-BIND-ONLY', now: NOW }),
    ).resolves.toEqual({ tokenId: 'tok-1', userId: 'u-1', familyId: 'fam-1' });
    expect(hit.calls[0].text).toContain('WHERE "tokenHash" = $1');
    expectTokenHashBindOnly(hit.calls);

    const miss = fakeTx([[]]);
    await expect(
      logoutTokenRow(miss.tx, { tokenHash: 'nope', now: NOW }),
    ).rejects.toBeInstanceOf(SessionNoopError);
  });

  it('family revoke returns a count only', async () => {
    const { tx, calls } = fakeTx([[{ id: 'a' }, { id: 'b' }]]);
    await expect(
      revokeSessionFamilyRow(tx, { familyId: 'fam-1', now: NOW }),
    ).resolves.toEqual({ revokedCount: 2 });
    expect(calls[0].text).not.toContain('tokenHash');
  });
});

describe('auth.secret changePasswordRow', () => {
  it('binds the new hash, enforces GUC self + ACTIVE, revokes sessions', async () => {
    const { tx, calls } = fakeTx([[{ id: 'u-1' }], [{ id: 't1' }]]);
    const result = await changePasswordRow(tx, {
      userId: 'u-1',
      newPasswordHash: 'NEW-HASH-BIND-ONLY',
      now: NOW,
    });
    expect(result).toEqual({ revokedCount: 1 });
    expect(JSON.stringify(result)).not.toContain('NEW-HASH-BIND-ONLY');
    expect(calls[0].text).toContain(
      "id::text = current_setting('app.operator_id', true)",
    );
    expect(calls[0].text).toContain("status = 'ACTIVE'");
    expect(calls[0].params).toContain('NEW-HASH-BIND-ONLY');
    expectNoMfaSecrets(calls);
    expectTokenHashBindOnly(calls);
  });

  it('zero-row update (mismatch/disabled) throws the parity 401', async () => {
    const { tx, calls } = fakeTx([[]]);
    await expect(
      changePasswordRow(tx, {
        userId: 'u-1',
        newPasswordHash: 'NEW-HASH-BIND-ONLY',
        now: NOW,
      }),
    ).rejects.toThrow('Platform account is not active');
    expect(calls).toHaveLength(1);
  });
});
