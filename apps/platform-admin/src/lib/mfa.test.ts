import { describe, expect, it } from 'vitest';
import {
  deriveMfaSetupRequired,
  deriveMfaSetupState,
  normalizePlatformMfaPolicy,
  extractTotpSecret,
  groupSecret,
  isBaTwoFactorChallenge,
  isTotpCode,
  profileMfaState,
} from './mfa';

describe('profileMfaState (profile never contradicts policy)', () => {
  it('required + not enrolled: Required badge + setup, never Disabled/optional', () => {
    const s = profileMfaState({
      mfaEnabled: false, mfaPolicy: 'required', role: 'SUPERADMIN',
    });
    expect(s).toMatchObject({ badge: 'Required', tone: 'danger', action: 'setup' });
    expect(s.note).not.toContain('Optional');
  });
  it('superadmin with missing policy fields still reads Required', () => {
    expect(profileMfaState({ role: 'SUPERADMIN' }).badge).toBe('Required');
  });
  it('required + enrolled: Enabled + manage', () => {
    expect(
      profileMfaState({ mfaEnabled: true, mfaPolicy: 'required', role: 'SUPERADMIN' }),
    ).toMatchObject({ badge: 'Enabled', action: 'manage' });
  });
  it('optional + not enrolled: Disabled + optional note + setup', () => {
    expect(
      profileMfaState({ mfaEnabled: false, mfaPolicy: 'optional', role: 'BILLING' }),
    ).toMatchObject({ badge: 'Disabled', action: 'setup' });
  });
  it('disabled policy: no action offered', () => {
    expect(
      profileMfaState({ mfaEnabled: false, mfaPolicy: 'disabled', role: 'READONLY' }),
    ).toMatchObject({ badge: 'Disabled', action: null });
  });
});

describe('groupSecret', () => {
  it('groups a 32-char secret in 4s', () => {
    expect(groupSecret('ABCDEFGHIJKLMNOPQRSTUVWXYZ234567')).toBe(
      'ABCD EFGH IJKL MNOP QRST UVWX YZ23 4567',
    );
  });

  it('leaves short secrets alone', () => {
    expect(groupSecret('ABC')).toBe('ABC');
  });
});

describe('isBaTwoFactorChallenge', () => {
  it('matches the twoFactorRedirect data shape', () => {
    expect(
      isBaTwoFactorChallenge({ twoFactorRedirect: true }, null),
    ).toBe(true);
    expect(isBaTwoFactorChallenge({ user: { id: 'u1' } }, null)).toBe(
      false,
    );
    expect(isBaTwoFactorChallenge(null, null)).toBe(false);
  });

  it('matches the TWO_FACTOR_REQUIRED error shape', () => {
    expect(
      isBaTwoFactorChallenge(null, { code: 'TWO_FACTOR_REQUIRED' }),
    ).toBe(true);
    expect(
      isBaTwoFactorChallenge(null, { body: { code: 'TWO_FACTOR_REQUIRED' } }),
    ).toBe(true);
    expect(isBaTwoFactorChallenge(null, { code: 'INVALID_CODE' })).toBe(
      false,
    );
  });
});

describe('deriveMfaSetupRequired', () => {
  it('forces enrolment only for SUPERADMINs without MFA', () => {
    expect(
      deriveMfaSetupRequired({ mfaEnabled: false, role: 'SUPERADMIN' }),
    ).toBe(true);
    expect(
      deriveMfaSetupRequired({ role: 'SUPERADMIN' }),
    ).toBe(true);
    expect(
      deriveMfaSetupRequired({ mfaEnabled: true, role: 'SUPERADMIN' }),
    ).toBe(false);
    expect(
      deriveMfaSetupRequired({ mfaEnabled: false, role: 'BILLING' }),
    ).toBe(false);
    expect(
      deriveMfaSetupRequired({ mfaEnabled: false, role: 'SUPPORT' }),
    ).toBe(false);
  });

  it('never forces enrolment when the server says mfaRequired=false', () => {
    expect(
      deriveMfaSetupRequired({
        mfaEnabled: false,
        mfaRequired: false,
        role: 'SUPERADMIN',
      }),
    ).toBe(false);
    expect(
      deriveMfaSetupRequired({
        mfaEnabled: false,
        mfaRequired: true,
        role: 'SUPERADMIN',
      }),
    ).toBe(true);
  });
});

describe('isTotpCode', () => {
  it('treats exactly six digits as TOTP and anything else as a recovery code', () => {
    expect(isTotpCode('123456')).toBe(true);
    expect(isTotpCode(' 123456 ')).toBe(true);
    expect(isTotpCode('ABCDE-FGHJK')).toBe(false);
    expect(isTotpCode('12345')).toBe(false);
    expect(isTotpCode('1234567')).toBe(false);
    expect(isTotpCode('12345a')).toBe(false);
  });
});

describe('extractTotpSecret', () => {
  it('pulls the secret out of an otpauth URI', () => {
    expect(
      extractTotpSecret(
        'otpauth://totp/EcoMate:op@example.com?secret=ABCD1234&issuer=EcoMate',
      ),
    ).toBe('ABCD1234');
    expect(extractTotpSecret('not-a-url')).toBe('');
    expect(extractTotpSecret('otpauth://totp/EcoMate:x?issuer=EcoMate')).toBe(
      '',
    );
  });
});

describe('deriveMfaSetupState matrix (policy x enrolled x prompt)', () => {
  const policies = ['required', 'optional', 'disabled'] as const;
  it('enrolled always challenges: no prompt, never skippable', () => {
    for (const mfaPolicy of policies) {
      for (const mfaSetupPrompt of [true, false]) {
        const d = deriveMfaSetupState({
          mfaEnabled: true, mfaPolicy, mfaSetupPrompt, role: 'BILLING',
        });
        expect(d.state).toBe('enrolled');
        expect(d.prompt).toBe(false);
        expect(d.canSkip).toBe(false);
      }
    }
  });
  it('required + prompt: setup-required, no skip', () => {
    const d = deriveMfaSetupState({
      mfaEnabled: false, mfaPolicy: 'required', mfaSetupPrompt: true, role: 'SUPPORT',
    });
    expect(d).toMatchObject({ state: 'setup-required', prompt: true, canSkip: false, required: true });
  });
  it('required + no prompt (grace): straight in, still required', () => {
    const d = deriveMfaSetupState({
      mfaEnabled: false, mfaPolicy: 'required', mfaSetupPrompt: false, role: 'SUPPORT',
    });
    expect(d).toMatchObject({ state: 'none', prompt: false, canSkip: false, required: true });
  });
  it('optional + prompt: setup-optional, skip allowed', () => {
    const d = deriveMfaSetupState({
      mfaEnabled: false, mfaPolicy: 'optional', mfaSetupPrompt: true, role: 'READONLY',
    });
    expect(d).toMatchObject({ state: 'setup-optional', prompt: true, canSkip: true, required: false });
  });
  it('optional + no prompt: straight in', () => {
    const d = deriveMfaSetupState({
      mfaEnabled: false, mfaPolicy: 'optional', mfaSetupPrompt: false, role: 'READONLY',
    });
    expect(d).toMatchObject({ state: 'none', prompt: false, canSkip: false });
  });
  it('disabled never prompts, even if prompt flag is set', () => {
    for (const mfaSetupPrompt of [true, false]) {
      const d = deriveMfaSetupState({
        mfaEnabled: false, mfaPolicy: 'disabled', mfaSetupPrompt, role: 'SUPERADMIN',
      });
      expect(d).toMatchObject({ state: 'none', prompt: false, canSkip: false, required: false });
    }
  });
  it('missing fields default from legacy mfaRequired/role', () => {
    expect(deriveMfaSetupState({ role: 'SUPERADMIN' }).state).toBe('setup-required');
    expect(deriveMfaSetupState({ role: 'BILLING' }).state).toBe('none');
    expect(
      deriveMfaSetupState({ role: 'BILLING', mfaRequired: true }).state,
    ).toBe('setup-required');
    expect(
      deriveMfaSetupState({ role: 'SUPERADMIN', mfaRequired: false }).state,
    ).toBe('none');
  });
});

describe('normalizePlatformMfaPolicy', () => {
  it('defaults every missing field', () => {
    expect(normalizePlatformMfaPolicy(null)).toEqual({
      platform: { SUPERADMIN: 'required', BILLING: 'optional', SUPPORT: 'optional', READONLY: 'optional' },
      tenantForce: { owner: 'inherit', admin: 'inherit' },
      graceDays: 0,
    });
    expect(
      normalizePlatformMfaPolicy({
        platform: { SUPPORT: 'disabled', BILLING: 'bogus' },
        tenantForce: { owner: 'required', admin: 'bogus' },
        graceDays: 7,
      }),
    ).toMatchObject({
      platform: { SUPPORT: 'disabled', BILLING: 'optional' },
      tenantForce: { owner: 'required', admin: 'inherit' },
      graceDays: 7,
    });
  });
});

describe('shouldShowMfaSetupBanner (dismissible, never blocking)', () => {
  it('shows only on explicit prompt + not enrolled + not disabled', async () => {
    const { shouldShowMfaSetupBanner } = await import('./mfa');
    expect(shouldShowMfaSetupBanner({ mfaSetupPrompt: true, mfaEnabled: false, mfaPolicy: 'optional' })).toBe(true);
    expect(shouldShowMfaSetupBanner({ mfaSetupPrompt: false, mfaEnabled: false, mfaPolicy: 'optional' })).toBe(false);
    expect(shouldShowMfaSetupBanner({ mfaEnabled: false, mfaPolicy: 'optional' })).toBe(false);
    expect(shouldShowMfaSetupBanner({ mfaSetupPrompt: true, mfaEnabled: true, mfaPolicy: 'optional' })).toBe(false);
    expect(shouldShowMfaSetupBanner({ mfaSetupPrompt: true, mfaEnabled: false, mfaPolicy: 'disabled' })).toBe(false);
    expect(shouldShowMfaSetupBanner(null)).toBe(false);
    expect(shouldShowMfaSetupBanner(undefined)).toBe(false);
  });
});
