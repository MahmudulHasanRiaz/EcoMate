import type { PlatformTx } from '../database';
import {
  activateMfaSecret,
  clearMfaSecretState,
  consumeMfaRecoveryCode,
  readMfaSecretState,
  regenerateMfaRecoveryCodes,
  setupMfaPendingSecret,
} from './mfa.secrets.drizzle';

/**
 * Fake-tx spec for auth.mfa.secrets (P12-B): pins conditional
 * exactly-once shapes (proved-secret WHERE-binds, array_remove
 * membership gate), 401/400 parity messages, and that secret
 * material is never RETURNING-ed. Real-DB proof:
 * platform-p12b-mfa-users-secrets.golden.spec.ts.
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

describe('mfa.secrets readMfaSecretState', () => {
  it('selects encrypted secrets + hashes under the strict purpose only', async () => {
    const { tx, calls } = fakeTx([
      [
        {
          email: 'op@example.com',
          role: 'SUPPORT',
          status: 'ACTIVE',
          mfaSecret: 'enc:v1:aaa',
          mfaPendingSecret: null,
          mfaEnabled: true,
          mfaRecoveryCodes: ['h1'],
        },
      ],
    ]);
    const state = await readMfaSecretState(tx, 'u-1');
    expect(state).toMatchObject({ role: 'SUPPORT', mfaEnabled: true });
    expect(calls[0].text).not.toContain('passwordHash');
    expect(calls[0].text).not.toContain('tokenHash');
  });

  it('null for a missing user (caller applies loadUser 401)', async () => {
    const { tx } = fakeTx([[]]);
    await expect(readMfaSecretState(tx, 'nope')).resolves.toBeNull();
  });
});

describe('mfa.secrets setup/activate', () => {
  it('setup binds encrypted pending only, ACTIVE-conditional, returns email', async () => {
    const { tx, calls } = fakeTx([[{ email: 'op@example.com' }]]);
    await expect(
      setupMfaPendingSecret(tx, {
        userId: 'u-1',
        encryptedPendingSecret: 'enc:v1:bbb',
      }),
    ).resolves.toEqual({ email: 'op@example.com' });
    expect(calls[0].text).toContain("status = 'ACTIVE'");
    expect(calls[0].text).toContain('RETURNING email');
    expect(calls[0].params[1]).toBe('enc:v1:bbb');
  });

  it('setup 401s a missing/disabled account', async () => {
    const { tx } = fakeTx([[]]);
    await expect(
      setupMfaPendingSecret(tx, {
        userId: 'u-1',
        encryptedPendingSecret: 'enc:v1:bbb',
      }),
    ).rejects.toThrow('Platform account is not active');
  });

  it('activate is conditional on the proved pending secret + revokes sessions', async () => {
    const { tx, calls } = fakeTx([[{ id: 'u-1' }], []]);
    await activateMfaSecret(tx, {
      userId: 'u-1',
      provedPendingSecret: 'enc:v1:bbb',
      recoveryCodeHashes: ['h1', 'h2'],
    });
    expect(calls[0].text).toContain('"mfaPendingSecret" = $2');
    expect(calls[0].text).toContain('"mfaSecret" = "mfaPendingSecret"');
    expect(calls[1].text).toContain('"PlatformRefreshToken"');
    for (const call of calls) {
      expect(call.text).not.toMatch(/RETURNING[^)]*mfa(Secret|PendingSecret|RecoveryCodes)/);
    }
  });

  it('activate 400s when the pending secret already rotated/consumed', async () => {
    const { tx, calls } = fakeTx([[]]);
    await expect(
      activateMfaSecret(tx, {
        userId: 'u-1',
        provedPendingSecret: 'enc:v1:old',
        recoveryCodeHashes: [],
      }),
    ).rejects.toThrow('No MFA setup in progress');
    expect(calls).toHaveLength(1);
  });
});

describe('mfa.secrets recovery consume/regenerate/clear', () => {
  it('consume is one membership-gated array_remove returning the count', async () => {
    const { tx, calls } = fakeTx([[{ remaining: 9 }]]);
    await expect(
      consumeMfaRecoveryCode(tx, { userId: 'u-1', recoveryCodeHash: 'h1' }),
    ).resolves.toEqual({ remaining: 9 });
    expect(calls[0].text).toContain('array_remove("mfaRecoveryCodes", $2)');
    expect(calls[0].text).toContain('$2 = ANY("mfaRecoveryCodes")');
    expect(calls[0].text).not.toContain('RETURNING "mfaRecoveryCodes"');
  });

  it('consume returns null when already consumed (exactly-once loser)', async () => {
    const { tx } = fakeTx([[]]);
    await expect(
      consumeMfaRecoveryCode(tx, { userId: 'u-1', recoveryCodeHash: 'h1' }),
    ).resolves.toBeNull();
  });

  it('regenerate is conditional on the proved active secret', async () => {
    const { tx, calls } = fakeTx([[{ id: 'u-1' }]]);
    await regenerateMfaRecoveryCodes(tx, {
      userId: 'u-1',
      provedSecret: 'enc:v1:aaa',
      recoveryCodeHashes: ['h9'],
    });
    expect(calls[0].text).toContain('"mfaSecret" = $2');
    expect(calls[0].text).toContain('"mfaEnabledAt" IS NOT NULL');
  });

  it('regenerate 400s after a concurrent reset', async () => {
    const { tx } = fakeTx([[]]);
    await expect(
      regenerateMfaRecoveryCodes(tx, {
        userId: 'u-1',
        provedSecret: 'enc:v1:aaa',
        recoveryCodeHashes: [],
      }),
    ).rejects.toThrow('MFA is not enabled for this account');
  });

  it('clear nulls MFA state, empties codes, revokes sessions', async () => {
    const { tx, calls } = fakeTx([[{ id: 'u-1' }], []]);
    await clearMfaSecretState(tx, 'u-1');
    expect(calls[0].text).toContain('"mfaSecret" = NULL');
    expect(calls[0].text).toContain('"mfaRecoveryCodes" = \'{}\'::text[]');
    expect(calls[1].text).toContain('"revokedAt" IS NULL');
  });

  it('clear is P2025-shaped for a missing user', async () => {
    const { tx } = fakeTx([[]]);
    await expect(clearMfaSecretState(tx, 'nope')).rejects.toMatchObject({
      code: 'P2025',
    });
  });
});
