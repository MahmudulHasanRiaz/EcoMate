import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Source gates for two console regressions (no DOM test env in this
 * app, same pattern as no-native-dialogs.test.ts):
 *
 * 1. Recovery codes re-shown after login. Login paths must never
 *    issue codes — BA's generate-backup-codes invalidates the
 *    previous set on every call, so login-time issuance both
 *    re-showed codes to already-configured operators and killed the
 *    codes they had saved. Codes come only from first setup
 *    (verifyMfaSetup) or explicit regenerate (account page).
 * 2. Search palette crash on open. Every hook must run before the
 *    closed early return, or the first Search click changes the
 *    hook count and React throws.
 */
const SRC_DIR = dirname(fileURLToPath(import.meta.url));
const read = (rel: string) => readFileSync(join(SRC_DIR, rel), 'utf8');

describe('login never issues recovery codes', () => {
  const auth = read('auth.tsx');
  const login = read('pages/login.tsx');

  it('auth provider has no login-time backup-code issuance', () => {
    expect(auth).not.toContain('generateBackupCodes');
    expect(auth).not.toContain('backup-codes-status');
    expect(auth).not.toContain('backup-codes-presented');
    expect(auth).not.toContain('maybeIssueFreshBackupCodes');
  });

  it('login page has no fresh-codes recovery branch', () => {
    expect(login).not.toContain('fresh-codes');
    expect(login).not.toContain('outcome.recoveryCodes');
  });

  it('first setup still returns the enrolment codes once', () => {
    expect(auth).toContain('verifyMfaSetup');
    expect(auth).toContain('pendingBackupCodesRef');
    expect(login).toContain('result.recoveryCodes');
  });

  it('explicit regenerate stays on the account page', () => {
    expect(read('pages/account.tsx')).toContain('generateBackupCodes');
  });
});

describe('search palette hooks run while closed', () => {
  const palette = read('components/search-palette.tsx');

  it('useDialogFocus(open) is called before the early return', () => {
    const hook = palette.indexOf('useDialogFocus(open)');
    const earlyReturn = palette.indexOf('if (!open) return null;');
    expect(hook).toBeGreaterThan(-1);
    expect(earlyReturn).toBeGreaterThan(-1);
    expect(hook).toBeLessThan(earlyReturn);
    expect(palette).not.toContain('useDialogFocus(true)');
  });
});

describe('boot session check cannot strand sign-in on loading', () => {
  const auth = read('auth.tsx');

  it('caps the loading status and settles unauthenticated', () => {
    // Staging 2026-12-22: sign-in stuck on the splash when the
    // session check hung — neither fetch had a timeout.
    expect(auth).toContain('SESSION_BOOT_TIMEOUT_MS = 8_000');
    expect(auth).toContain("settleSessionStatus('unauthenticated')");
    expect(auth).toContain('clearTimeout(timer)');
  });

  it('/auth/me fetch itself times out', () => {
    expect(auth).toContain('AbortSignal.timeout(15_000)');
  });
});
