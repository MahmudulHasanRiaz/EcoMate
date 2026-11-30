// Email-OTP sign-in TOTP gate for CONSOLE OPERATORS (2026-11-30).
// Port 4324 (own server, own rate-limit budgets). Run with: npm test
//
// BA 1.7.28's twoFactor plugin gates ONLY credential sign-ins
// (/sign-in/email|username|phone-number) — /sign-in/email-otp creates a
// session directly. The root after-hook in src/auth-options.ts replicates
// the plugin's credential challenge for /sign-in/email-otp, OPERATOR-ONLY:
// a TOTP-enabled operator who signs in by email OTP must still prove
// TOTP (200 { twoFactorRedirect: true, twoFactorMethods: ['totp'] }, no
// session row, no session cookie), while tenant staff keep the documented
// tenant behaviour (mailbox OTP alone signs them in).
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  api,
  Jar,
  signUpAndIn,
  startTestServer,
  totpCode,
  totpSecretFromUri,
  TEST_PASSWORD,
  type TestServer,
} from './helpers.js';
import { clearCapturedMail, getCapturedMail } from '../src/mailer.js';

const PORT = 4324;
let srv: TestServer;

test.before(async () => {
  srv = await startTestServer(PORT);
});

test.after(async () => {
  await srv.close();
});

/** Send a sign-in OTP over HTTP and return its code from the captured mail. */
async function sendOtp(email: string): Promise<string> {
  clearCapturedMail();
  const send = await api(srv.baseUrl, '/api/better-auth/email-otp/send-verification-otp', {
    body: { email, type: 'sign-in' },
  });
  assert.equal(send.status, 200, send.text);
  const found = getCapturedMail()
    .filter((m) => m.type === 'otp' && m.to === email && m.otpType === 'sign-in')
    .at(-1);
  assert.ok(found, `expected a captured sign-in OTP mail to ${email}`);
  assert.match(found.otp ?? '', /^\d{6}$/);
  return found.otp as string;
}

/**
 * Sign up a fresh user, mark the mailbox verified (so BA's
 * revokeUnprovenAccountAccess cannot wipe the credential account on
 * email-OTP sign-in), optionally give them a platformRole, and
 * optionally enrol TOTP. Returns email + the TOTP secret when enrolled.
 */
async function makeUser(opts: {
  prefix: string;
  platformRole?: string;
  withTotp?: boolean;
}): Promise<{ email: string; userId: string; secret?: string }> {
  const { email, jar, userId } = await signUpAndIn(srv.baseUrl, opts.prefix);
  await srv.prisma.user.update({
    where: { id: userId },
    data: {
      emailVerified: true,
      ...(opts.platformRole ? { platformRole: opts.platformRole } : {}),
    },
  });
  let secret: string | undefined;
  if (opts.withTotp) {
    const enable = await api(srv.baseUrl, '/api/better-auth/two-factor/enable', {
      body: { password: TEST_PASSWORD },
      jar,
    });
    assert.equal(enable.status, 200, enable.text);
    secret = totpSecretFromUri(String(enable.json?.totpURI ?? ''));
    const verify = await api(
      srv.baseUrl,
      '/api/better-auth/two-factor/verify-totp',
      { body: { code: totpCode(secret) }, jar },
    );
    assert.equal(verify.status, 200, verify.text);
    // verify-totp ROTATES the session (new token) — the jar must pick the
    // new cookies up, or sign-out below presents a stale token and the
    // rotated session row survives (auth-flows.test.ts pattern).
    jar.addFrom(verify.setCookie);
  }
  // Always sign out: the sign-up session row must not survive fixture
  // setup, or the sign-in under test counts a second session row.
  await api(srv.baseUrl, '/api/better-auth/sign-out', { method: 'POST', jar });
  // Clean slate: no session row may survive fixture setup.
  const leftover = await srv.prisma.session.findMany({ where: { userId } });
  assert.equal(leftover.length, 0, 'no session row survives fixture setup');
  return { email, userId, secret };
}

test('operator WITHOUT TOTP: email OTP signs straight in (no challenge)', async () => {
  const { email, userId } = await makeUser({
    prefix: 'op-no-totp',
    platformRole: 'SUPERADMIN',
  });
  const otp = await sendOtp(email);
  const signIn = await api(srv.baseUrl, '/api/better-auth/sign-in/email-otp', {
    body: { email, otp },
  });
  assert.equal(signIn.status, 200, signIn.text);
  assert.equal(signIn.json?.twoFactorRedirect, undefined);
  assert.equal(signIn.json?.user?.email, email);
  const sessions = await srv.prisma.session.findMany({ where: { userId } });
  assert.equal(sessions.length, 1, 'one session row exists');
});

test('tenant staff WITH TOTP: email OTP signs straight in (tenant design preserved)', async () => {
  const { email, userId } = await makeUser({
    prefix: 'tenant-totp',
    withTotp: true,
  });
  const otp = await sendOtp(email);
  const signIn = await api(srv.baseUrl, '/api/better-auth/sign-in/email-otp', {
    body: { email, otp },
  });
  assert.equal(signIn.status, 200, signIn.text);
  assert.equal(signIn.json?.twoFactorRedirect, undefined);
  assert.equal(signIn.json?.user?.email, email);
  const sessions = await srv.prisma.session.findMany({ where: { userId } });
  assert.equal(sessions.length, 1, 'one session row exists — no challenge minted');
});

test('operator WITH TOTP: email OTP returns the 200 challenge, no session — then TOTP completes it', async () => {
  const { email, userId, secret } = await makeUser({
    prefix: 'op-totp',
    platformRole: 'SUPERADMIN',
    withTotp: true,
  });
  assert.ok(secret, 'TOTP enrolled');
  // The HTTP send proves the server.ts pre-dispatch gate lets a platform
  // operator through (operators are central users, not tenant members).
  const otp = await sendOtp(email);

  const jar = new Jar();
  const signIn = await api(srv.baseUrl, '/api/better-auth/sign-in/email-otp', {
    body: { email, otp },
    jar,
  });
  assert.equal(signIn.status, 200, signIn.text);
  // Same shape as the password-flow challenge (auth-flows.test.ts):
  // 200 + twoFactorRedirect, no session cookie, signed 2FA cookie.
  assert.equal(signIn.json?.twoFactorRedirect, true);
  assert.deepEqual(signIn.json?.twoFactorMethods, ['totp']);
  jar.addFrom(signIn.setCookie);
  assert.ok(!jar.has('session_token'), 'no session cookie during a 2FA challenge');
  assert.ok(jar.has('two_factor'), 'challenge carries the signed 2FA cookie');
  // No session row may exist between challenge and code (Q11 invariant).
  const sessions = await srv.prisma.session.findMany({ where: { userId } });
  assert.equal(sessions.length, 0, 'no session row exists during the challenge');
  const challengeRow = await srv.prisma.verification.findFirst({
    where: { identifier: { startsWith: '2fa-' }, value: userId },
  });
  assert.ok(challengeRow, '2fa-* verification value was minted');

  const challenge = await api(srv.baseUrl, '/api/better-auth/two-factor/verify-totp', {
    body: { code: totpCode(secret!) },
    jar,
  });
  assert.equal(challenge.status, 200, challenge.text);
  assert.ok(challenge.json?.token, 'challenge verify returns a session token');
  assert.equal(challenge.json?.user?.email, email);
  jar.addFrom(challenge.setCookie);
  const session = await api(srv.baseUrl, '/api/better-auth/get-session', { jar });
  assert.equal(session.status, 200);
  assert.equal(session.json?.user?.email, email);
  assert.equal(session.json?.user?.twoFactorEnabled, true);
});
