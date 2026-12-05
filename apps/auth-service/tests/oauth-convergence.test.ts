// OAuth convergence e2e (roadmap 2026-12-05, item 1) — the permanent
// fix proof for "booting before platform-api leaves OAuth empty until
// restart":
//
//   1. boot the REAL createAuth with platform-api DOWN (reserved-then-
//      closed port) and no env Google credentials → boot retries are
//      bounded, the service still boots, and sign-in/social builds a
//      redirect WITHOUT the platform client id (broken sign-in),
//   2. platform-api ARRIVES (the stub starts on the same port),
//   3. one refresher tick rebuilds the Better Auth instance, and
//   4. the SAME sign-in/social call now returns the provider URL with
//      the stored client id — no restart, no process change.
//
// The Better Auth context is memoized (dist/auth/base.mjs resolves the
// context once), so the rebuild-and-swap in createAuth is what makes
// this converge; a plain config loader fix could not.
//
// Run with: npm test (node --import tsx --test). Needs the scratch
// ecomate_auth Postgres (helpers.testEnv default 127.0.0.1:55432).
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

process.env['NODE_ENV'] = 'test';
process.env['AUTH_DB_URL'] =
  process.env['AUTH_DB_URL'] ??
  'postgresql://postgres@127.0.0.1:55432/ecomate_auth';
process.env['BETTER_AUTH_SECRET'] ??= 'convergence-test-secret-0123456789ab';
process.env['AUTH_MAIL_MODE'] = 'test';
process.env['AUTH_SMS_MODE'] = 'test';
process.env['INTERNAL_SERVICE_SECRET'] = 'convergence-internal-secret';
process.env['AUTH_ALLOWED_HOSTS'] = '127.0.0.1,localhost';
process.env['AUTH_TRUSTED_HOSTS'] = '127.0.0.1,localhost';
process.env['AUTH_BASE_PROTOCOL'] = 'http';
process.env['AUTH_TENANT_PRIMARY_DOMAIN'] = 'staging.faah.net';
// Bounded boot retry (fast for tests) + manual-tick refresher.
process.env['AUTH_OAUTH_BOOT_RETRY_ATTEMPTS'] = '2';
process.env['AUTH_OAUTH_BOOT_RETRY_BASE_MS'] = '10';
process.env['AUTH_OAUTH_SETTINGS_REFRESH_MS'] = '3600000';

import { createAuth } from '../src/auth.js';
import { loadConfig } from '../src/config.js';
import { closePrisma } from '../src/prisma.js';

const GOOGLE_CLIENT_ID = 'convergence-google-id';
const GOOGLE_CLIENT_SECRET = 'convergence-google-secret';

/** Reserve a port, close the listener — the address stays unbound. */
async function reserveDeadPort(): Promise<number> {
  const probe = http.createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

test('social sign-in converges when platform-api arrives after boot', async () => {
  const deadPort = await reserveDeadPort();
  // Platform-api DOWN at boot: the old bug baked empty provider
  // credentials in right here, permanently.
  process.env['AUTH_PLATFORM_API_URL'] = `http://127.0.0.1:${deadPort}/api`;
  const config = loadConfig();
  const { auth, oauthRefresher } = await createAuth(config);
  let platformStub: http.Server | null = null;

  const startSignIn = () =>
    auth.handler(
      new Request('http://127.0.0.1/api/better-auth/sign-in/social', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          provider: 'google',
          callbackURL: 'http://127.0.0.1/app/cb',
          errorCallbackURL: 'http://127.0.0.1/app/err',
          newUserCallbackURL: 'http://127.0.0.1/app/new',
        }),
      }),
    );

  try {
    // Before platform-api: the redirect must NOT carry the platform
    // client id (empty credentials = broken sign-in for the user).
    const before = await startSignIn();
    const beforeText = await before.text();
    let beforeBody: Record<string, unknown> = {};
    try {
      beforeBody = JSON.parse(beforeText) as Record<string, unknown>;
    } catch {
      // A non-JSON degraded answer is exactly the broken state.
    }
    assert.ok(
      !JSON.stringify(beforeBody).includes(GOOGLE_CLIENT_ID),
      `broken boot state expected, got: ${beforeText.slice(0, 200)}`,
    );

    // platform-api ARRIVES on the same (previously dead) port.
    let settingsHits = 0;
    platformStub = http.createServer((req, res) => {
      if (req.url?.includes('/internal/settings/oauth')) {
        settingsHits += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            google: {
              enabled: true,
              clientId: GOOGLE_CLIENT_ID,
              clientSecret: GOOGLE_CLIENT_SECRET,
            },
          }),
        );
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end('{}');
    });
    await new Promise<void>((resolve) =>
      platformStub.listen(deadPort, '127.0.0.1', resolve),
    );

    // One refresher tick: force-fetch + rebuild-if-changed.
    const tick = await oauthRefresher.tick();
    assert.equal(tick.rebuilt, true);
    assert.ok(settingsHits >= 1);

    // The SAME sign-in/social call now redirects with the stored
    // credentials — no restart, no process change.
    const after = await startSignIn();
    const afterText = await after.text();
    assert.equal(after.status, 200, afterText.slice(0, 200));
    const afterBody = JSON.parse(afterText) as { url?: string };
    assert.ok(afterBody.url, 'provider url returned after convergence');
    assert.ok(
      afterBody.url?.includes(`client_id=${GOOGLE_CLIENT_ID}`),
      `provider url must carry the platform client id, got: ${afterBody.url}`,
    );

    // A tick with unchanged settings must not rebuild again.
    const second = await oauthRefresher.tick();
    assert.equal(second.rebuilt, false);
  } finally {
    oauthRefresher.stop();
    platformStub?.close();
    await closePrisma();
  }
});
