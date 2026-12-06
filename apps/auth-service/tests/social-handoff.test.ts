// Central-redirect OAuth — social session handoff (plan §4.2, §7).
// Ports 4325 (service) / 4338 (fake IdP) / 4339 (fake platform-api
// registry). Run with: npm test
//
// Flow under test (fake generic-OAuth IdP stands in for Google):
// sign-in/social with a CENTRAL callbackURL (the landing endpoint) →
// IdP authorize → BA callback → 302 landing → mint code → 302 consume
// on the tenant host → fresh tenant session → 302 return-to.
// Negative tests: replayed code, wrong tenant, forged return-to,
// expired code, landing without a session — all must fail closed.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  api,
  Jar,
  signUpAndIn,
  startTestServer,
  TEST_PASSWORD,
  totpCode,
  totpSecretFromUri,
  type TestServer,
} from './helpers.js';
import { setFakeIdpEmail } from '../src/test-fake-idp.js';
import {
  CONSOLE_SOCIAL_ORG_ID,
  hashSocialHandoffCode,
  socialHandoffSweeper,
  validateReturnTo,
} from '../src/social-handoff.js';

const PORT = 4325;
const IDP_PORT = 4338;
const REGISTRY_PORT = 4339;
const INTERNAL_SECRET = 'test-internal-secret-social-handoff';
const CANARY_HOST = 'canary-test-store.staging.faah.net';
const FEATURES_HOST = 'features-test-store.staging.faah.net';
const CUSTOM_HOST = 'shop.custom.example';
const CONSOLE_HOST = 'saas.staging.em.commercians.com';
const CANARY_ORG = 'org_canary';
const FEATURES_ORG = 'org_features';

process.env['NODE_ENV'] = 'test';
process.env['AUTH_FAKE_IDP_AUTHORIZATION_URL'] =
  `http://127.0.0.1:${IDP_PORT}/authorize`;
process.env['AUTH_FAKE_IDP_TOKEN_URL'] =
  `http://127.0.0.1:${IDP_PORT}/token`;
process.env['INTERNAL_SERVICE_SECRET'] = INTERNAL_SECRET;
process.env['AUTH_PLATFORM_API_URL'] = `http://127.0.0.1:${REGISTRY_PORT}`;
process.env['AUTH_TRUSTED_HOSTS'] = 'faah.net,em.commercians.com,ecomate.bd';
process.env['AUTH_ALLOWED_HOSTS'] =
  `127.0.0.1:${PORT},localhost:${PORT},*.faah.net,faah.net,${CUSTOM_HOST},${CONSOLE_HOST}`;
process.env['AUTH_TENANT_PRIMARY_DOMAIN'] = 'staging.faah.net';

let srv: TestServer;
let idp: http.Server;
let fakeRegistry: http.Server;

function startFakeIdp(): Promise<http.Server> {
  const server = http.createServer((req, res) => {
    const u = new URL(req.url ?? '/', `http://127.0.0.1:${IDP_PORT}`);
    if (u.pathname === '/authorize' && req.method === 'GET') {
      const redirectUri = u.searchParams.get('redirect_uri') ?? '';
      const state = u.searchParams.get('state') ?? '';
      res.writeHead(302, {
        Location: `${redirectUri}?code=fakecode123&state=${encodeURIComponent(state)}`,
      });
      res.end();
      return;
    }
    if (u.pathname === '/token' && req.method === 'POST') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            access_token: 'fake-access-token',
            token_type: 'Bearer',
            expires_in: 3600,
            scope: 'openid email profile',
          }),
        );
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  return new Promise((resolve) => {
    server.listen(IDP_PORT, '127.0.0.1', () => resolve(server));
  });
}

const registryTenants = [
  { id: CANARY_ORG, slug: 'canary-test-store', hosts: [CANARY_HOST, CUSTOM_HOST] },
  { id: FEATURES_ORG, slug: 'features-test-store', hosts: [FEATURES_HOST] },
];

function startFakeRegistry(): Promise<http.Server> {
  const server = http.createServer((req, res) => {
    if (req.url === '/internal/tenants/registry') {
      if (req.headers['x-platform-service-token'] !== INTERNAL_SECRET) {
        res.writeHead(401);
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          generatedAt: new Date().toISOString(),
          tenants: registryTenants,
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  return new Promise((resolve) => {
    server.listen(REGISTRY_PORT, '127.0.0.1', () => resolve(server));
  });
}

/** Raw GET with a spoofed Host header (fetch cannot set Host). */
function hostGet(
  host: string,
  path: string,
  cookie?: string,
): Promise<{
  status: number;
  location: string | null;
  setCookie: string[];
  body: string;
}> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: PORT,
        path,
        method: 'GET',
        headers: {
          Host: host,
          ...(cookie ? { Cookie: cookie } : {}),
        },
      },
      (res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            location: res.headers.location ?? null,
            setCookie: (res.headers['set-cookie'] ?? []) as string[],
            body,
          }),
        );
      },
    );
    req.on('error', reject);
    req.end();
  });
}

/**
 * sign-in/social (fake IdP) with the CENTRAL landing as callbackURL,
 * through the IdP authorize + BA callback. Returns the callback's
 * redirect (the landing URL) and the jar holding the central session.
 */
async function runCentralSocialFlow(
  returnTo: string,
  email: string,
): Promise<{ location: string | null; jar: Jar; status: number }> {
  setFakeIdpEmail(email);
  const jar = new Jar();
  const landingUrl =
    `${srv.baseUrl}/api/better-auth/social/landing?rt=${encodeURIComponent(returnTo)}`;
  const errorUrl =
    `${srv.baseUrl}/api/better-auth/social/error?rt=${encodeURIComponent(returnTo)}`;
  const start = await api(srv.baseUrl, '/api/better-auth/sign-in/social', {
    body: {
      provider: 'fakeidp',
      callbackURL: landingUrl,
      errorCallbackURL: errorUrl,
    },
    jar,
  });
  assert.equal(start.status, 200, start.text);
  const authUrl = String(start.json?.url ?? '');
  assert.ok(authUrl.startsWith(`http://127.0.0.1:${IDP_PORT}/authorize`));
  jar.addFrom(start.setCookie);
  const step1 = await fetch(authUrl, { redirect: 'manual' });
  assert.equal(step1.status, 302);
  const callbackUrl = step1.headers.get('location') ?? '';
  assert.ok(
    callbackUrl.includes('/callback/fakeidp'),
    `IdP redirects to the BA callback, got ${callbackUrl}`,
  );
  const step2 = await fetch(callbackUrl, {
    headers: { cookie: jar.header() },
    redirect: 'manual',
  });
  // The BA callback processes the provider code, creates the central
  // session, and redirects to the callbackURL — the landing endpoint.
  assert.equal(step2.status, 302);
  assert.ok(
    (step2.headers.get('location') ?? '').startsWith(landingUrl),
    `callback redirects to the central landing, got ${step2.headers.get('location')}`,
  );
  const cbJar = new Jar();
  cbJar.addFrom(step2.headers.getSetCookie?.() ?? []);
  return {
    status: step2.status,
    location: step2.headers.get('location'),
    jar: cbJar,
  };
}

/** Follow a landing 302 to its consume URL and consume it on `host`. */
async function consumeOn(
  landingLocation: string | null,
  host: string,
): Promise<{
  status: number;
  location: string | null;
  setCookie: string[];
}> {
  assert.ok(landingLocation, 'landing redirected');
  const consumeUrl = new URL(landingLocation);
  assert.equal(consumeUrl.hostname, host.replace(/:\d+$/, ''));
  return hostGet(
    host,
    `${consumeUrl.pathname}${consumeUrl.search}`,
  );
}

let plainUser: { email: string; userId: string };
let memberUser: { email: string; userId: string };

test.before(async () => {
  idp = await startFakeIdp();
  fakeRegistry = await startFakeRegistry();
  srv = await startTestServer(PORT);
  // Seed the two org rows the registry maps hosts to (slug + createdAt
  // are the only required fields; metadata stays null).
  // Upserts: the scratch DB persists across runs, so a second run must
  // not collide on the seeded org ids.
  await srv.prisma.organization.upsert({
    where: { id: CANARY_ORG },
    update: {},
    create: {
      id: CANARY_ORG,
      name: 'Canary Test Store',
      slug: 'canary-test-store',
      createdAt: new Date(),
    },
  });
  await srv.prisma.organization.upsert({
    where: { id: FEATURES_ORG },
    update: {},
    create: {
      id: FEATURES_ORG,
      name: 'Features Test Store',
      slug: 'features-test-store',
      createdAt: new Date(),
    },
  });
});

test.after(async () => {
  await srv.close();
  await new Promise<void>((resolve) => idp.close(() => resolve()));
  await new Promise<void>((resolve) => fakeRegistry.close(() => resolve()));
});

test('fixtures: plain user + org member user', async () => {
  const plain = await signUpAndIn(srv.baseUrl, 'handoff-plain');
  plainUser = { email: plain.email, userId: plain.userId };
  const member = await signUpAndIn(srv.baseUrl, 'handoff-member');
  memberUser = { email: member.email, userId: member.userId };
  // BA only auto-links a provider identity to an existing email user
  // when the email is verified (else `account_not_linked`) — same as
  // the social-totp fixtures.
  await srv.prisma.user.updateMany({
    where: { id: { in: [plain.userId, member.userId] } },
    data: { emailVerified: true },
  });
  await srv.prisma.member.upsert({
    where: { id: 'member_canary_owner' },
    update: { userId: member.userId },
    create: {
      id: 'member_canary_owner',
      organizationId: CANARY_ORG,
      userId: member.userId,
      role: 'owner',
      createdAt: new Date(),
    },
  });
});

test('validateReturnTo: allowlist only', async () => {
  assert.ok(srv.registry, 'registry configured in this file');
  const ok = await validateReturnTo(
    `https://${CANARY_HOST}/admin`,
    srv.registry,
  );
  assert.equal(ok?.organizationId, CANARY_ORG);
  assert.equal(ok?.host, CANARY_HOST);
  const custom = await validateReturnTo(
    `https://${CUSTOM_HOST}/account`,
    srv.registry,
  );
  assert.equal(custom?.organizationId, CANARY_ORG);
  for (const bad of [
    'https://evil.example/admin',
    'http://canary-test-store.staging.faah.net/admin',
    `https://${CANARY_HOST}/settings`,
    `https://${CANARY_HOST}/api/better-auth/get-session`,
    'https://auth.em.commercians.com/admin',
    `https://${CANARY_HOST}/admin?code=stolen`,
    `//${CANARY_HOST}/admin`,
    '',
  ]) {
    assert.equal(
      await validateReturnTo(bad, srv.registry),
      null,
      `rejected: ${bad}`,
    );
  }
  assert.equal(
    await validateReturnTo(`https://${CANARY_HOST}/admin`, null),
    null,
    'null registry fails closed',
  );
});

test('validateReturnTo: console return-to (allowlisted host, no tenant)', async () => {
  const consoleHosts = ['console.em.commercians.com', 'saas.em.commercians.com', CONSOLE_HOST];
  const ok = await validateReturnTo(
    `https://${CONSOLE_HOST}/login`,
    srv.registry,
    consoleHosts,
  );
  assert.equal(ok?.host, CONSOLE_HOST);
  assert.equal(ok?.organizationId, CONSOLE_SOCIAL_ORG_ID);
  assert.equal(ok?.returnTo, `https://${CONSOLE_HOST}/login`);
  // Prod console host too.
  const prod = await validateReturnTo(
    'https://console.em.commercians.com/login',
    srv.registry,
    consoleHosts,
  );
  assert.equal(prod?.organizationId, CONSOLE_SOCIAL_ORG_ID);
  // A console return-to needs no registry at all (the registry can
  // never resolve a non-tenant host).
  assert.equal(
    (
      await validateReturnTo(
        `https://${CONSOLE_HOST}/login`,
        null,
        consoleHosts,
      )
    )?.organizationId,
    CONSOLE_SOCIAL_ORG_ID,
  );
  for (const bad of [
    // Console host, non-login path.
    `https://${CONSOLE_HOST}/settings`,
    `https://${CONSOLE_HOST}/api/better-auth/get-session`,
    // Console host, wrong scheme.
    `http://${CONSOLE_HOST}/login`,
    // Not an allowlisted console host.
    'https://saas.evil.example/login',
    // Central host is never a return-to, even with an allowlist.
    'https://auth.staging.em.commercians.com/login',
  ]) {
    assert.equal(
      await validateReturnTo(bad, srv.registry, consoleHosts),
      null,
      `rejected: ${bad}`,
    );
  }
  // Console host but no allowlist passed: the registry cannot resolve
  // it, so it fails closed like any unknown host.
  assert.equal(
    await validateReturnTo(`https://${CONSOLE_HOST}/login`, srv.registry),
    null,
    'console host without an allowlist fails closed',
  );
});

test('validateReturnTo: mobile-app marker return-to (central host, exact path)', async () => {
  const consoleHosts = ['console.em.commercians.com', 'saas.em.commercians.com', CONSOLE_HOST];
  const staging = await validateReturnTo(
    'https://auth.staging.em.commercians.com/auth/social/app-return',
    srv.registry,
    consoleHosts,
  );
  assert.equal(staging?.host, 'auth.staging.em.commercians.com');
  assert.equal(staging?.organizationId, CONSOLE_SOCIAL_ORG_ID);
  assert.equal(staging?.appReturn, true);
  // Prod central host too, and the marker needs no registry at all.
  assert.equal(
    (
      await validateReturnTo(
        'https://auth.em.commercians.com/auth/social/app-return',
        srv.registry,
        [],
      )
    )?.appReturn,
    true,
  );
  assert.equal(
    (
      await validateReturnTo(
        'https://auth.staging.em.commercians.com/auth/social/app-return',
        null,
        [],
      )
    )?.appReturn,
    true,
  );
  for (const bad of [
    // Central host, any other path: still rejected.
    'https://auth.staging.em.commercians.com/login',
    'https://auth.staging.em.commercians.com/auth/social/app-return/extra',
    'https://auth.staging.em.commercians.com/auth/social/start',
    // Marker path on a non-central host: rejected.
    'https://saas.staging.em.commercians.com/auth/social/app-return',
    `https://${CANARY_HOST}/auth/social/app-return`,
    // Wrong scheme.
    'http://auth.staging.em.commercians.com/auth/social/app-return',
  ]) {
    assert.equal(
      await validateReturnTo(bad, srv.registry, consoleHosts),
      null,
      `rejected: ${bad}`,
    );
  }
});

test('start page: valid request renders, bad provider / forged rt 400', async () => {
  const rt = `https://${CANARY_HOST}/admin`;
  const good = await api(
    srv.baseUrl,
    `/auth/social/start?provider=google&rt=${encodeURIComponent(rt)}`,
  );
  assert.equal(good.status, 200, good.text);
  assert.ok(good.text.includes('/api/better-auth/sign-in/social'));
  assert.ok(good.text.includes('/social/landing'));
  assert.ok(good.text.includes(encodeURIComponent(rt)));
  const badProvider = await api(
    srv.baseUrl,
    `/auth/social/start?provider=apple&rt=${encodeURIComponent(rt)}`,
  );
  assert.equal(badProvider.status, 400);
  const forged = await api(
    srv.baseUrl,
    `/auth/social/start?provider=google&rt=${encodeURIComponent('https://evil.example/admin')}`,
  );
  assert.equal(forged.status, 400);
});

test('start page: console return-to renders', async () => {
  const rt = `https://${CONSOLE_HOST}/login`;
  const good = await api(
    srv.baseUrl,
    `/auth/social/start?provider=google&rt=${encodeURIComponent(rt)}`,
  );
  assert.equal(good.status, 200, good.text);
  assert.ok(good.text.includes('/api/better-auth/sign-in/social'));
  assert.ok(good.text.includes('/social/landing'));
  assert.ok(good.text.includes(encodeURIComponent(rt)));
  // Console host, non-login path: still 400.
  const badPath = await api(
    srv.baseUrl,
    `/auth/social/start?provider=google&rt=${encodeURIComponent(`https://${CONSOLE_HOST}/settings`)}`,
  );
  assert.equal(badPath.status, 400);
});

test('start page: app marker return-to renders', async () => {
  const rt = 'https://auth.staging.em.commercians.com/auth/social/app-return';
  const good = await api(
    srv.baseUrl,
    `/auth/social/start?provider=google&rt=${encodeURIComponent(rt)}`,
  );
  assert.equal(good.status, 200, good.text);
  assert.ok(good.text.includes('/api/better-auth/sign-in/social'));
  assert.ok(good.text.includes('/social/landing'));
  assert.ok(good.text.includes(encodeURIComponent(rt)));
});

test('app-return page: cancel bounces back to the app scheme', async () => {
  const res = await api(srv.baseUrl, '/auth/social/app-return');
  assert.equal(res.status, 302);
  assert.equal(
    res.headers.get('location'),
    'ecomate://auth/social?error=cancelled',
  );
});

test('two-factor page: valid rt renders, forged rt 400', async () => {
  const rt = `https://${CANARY_HOST}/admin`;
  const good = await api(
    srv.baseUrl,
    `/auth/two-factor?rt=${encodeURIComponent(rt)}`,
  );
  assert.equal(good.status, 200, good.text);
  assert.ok(good.text.includes('/two-factor/verify-totp'));
  assert.ok(good.text.includes('/social/landing'));
  const forged = await api(
    srv.baseUrl,
    `/auth/two-factor?rt=${encodeURIComponent('https://evil.example/admin')}`,
  );
  assert.equal(forged.status, 400);
});

test('full flow: central callback → landing → consume → tenant session (non-member)', async () => {
  const rt = `https://${CANARY_HOST}/admin`;
  const cb = await runCentralSocialFlow(rt, plainUser.email);
  assert.equal(cb.status, 302, 'callback redirects to landing');
  assert.ok(cb.location?.includes('/social/landing?rt='));
  const landing = await fetch(cb.location as string, {
    headers: { cookie: cb.jar.header() },
    redirect: 'manual',
  });
  assert.equal(landing.status, 302, 'landing redirects to consume');
  assert.ok(
    landing.headers.get('location')?.includes('/social/consume?code='),
    `landing → consume URL, got ${landing.headers.get('location')}`,
  );
  // The landing carries the validated return-to back to consume (`rt`)
  // so consume failures land on the right surface (§4.2 fail-surface).
  assert.ok(
    landing.headers.get('location')?.includes(`rt=${encodeURIComponent(rt)}`),
    `landing → consume carries rt, got ${landing.headers.get('location')}`,
  );
  const consumeLocation = landing.headers.get('location');
  const consumed = await consumeOn(consumeLocation, CANARY_HOST);
  assert.equal(consumed.status, 302, 'consume redirects to return-to');
  assert.equal(consumed.location, rt);
  const cookieNames = consumed.setCookie.map(
    (s) => s.split(';')[0].split('=')[0],
  );
  assert.ok(
    cookieNames.some((n) => n.includes('session_token')),
    `tenant session cookie set, got ${cookieNames.join(',')}`,
  );
  // The tenant session is live on the tenant host — and carries NO
  // activeOrganizationId for a non-member (§7 S4).
  const tenantJar = new Jar();
  tenantJar.addFrom(consumed.setCookie);
  const sess = await hostGet(
    CANARY_HOST,
    '/api/better-auth/get-session',
    tenantJar.header(),
  );
  assert.equal(sess.status, 200, sess.body);
  const sessJson = JSON.parse(sess.body) as Record<string, any>;
  assert.equal(sessJson.user?.email, plainUser.email);
  assert.ok(
    !sessJson.session?.activeOrganizationId,
    'non-member session has no active org',
  );
});

test('full flow: app return-to → landing redirects to the app scheme, code exchanges', async () => {
  const rt = 'https://auth.staging.em.commercians.com/auth/social/app-return';
  const cb = await runCentralSocialFlow(rt, plainUser.email);
  assert.equal(cb.status, 302, 'callback redirects to landing');
  const landing = await fetch(cb.location as string, {
    headers: { cookie: cb.jar.header() },
    redirect: 'manual',
  });
  assert.equal(landing.status, 302, 'landing redirects to the app');
  const location = landing.headers.get('location') ?? '';
  assert.ok(
    /^ecomate:\/\/auth\/social\?code=[0-9a-f]{64}$/.test(location),
    `landing → app scheme with code, got ${location}`,
  );
  // The code the landing minted is a live app code: exchange it for
  // a session token (the app's whole return path, end to end).
  const code = new URL(location).searchParams.get('code') as string;
  const exchanged = await api(
    srv.baseUrl,
    '/api/better-auth/social/app-exchange',
    { body: { code } },
  );
  assert.equal(exchanged.status, 200, exchanged.text);
  assert.ok(String(exchanged.json?.token ?? '').length > 10, 'token returned');
  assert.equal(exchanged.json?.user?.email, plainUser.email);
});

test('error landing: app return-to bounces errors to the app scheme', async () => {
  const rt = 'https://auth.staging.em.commercians.com/auth/social/app-return';
  const denied = await api(
    srv.baseUrl,
    `/api/better-auth/social/error?rt=${encodeURIComponent(rt)}&error=access_denied`,
  );
  assert.equal(denied.status, 302);
  assert.equal(
    denied.headers.get('location'),
    'ecomate://auth/social?error=access_denied',
  );
  // TOTP still goes to the central 2FA page, which resumes to the
  // landing with the same rt after verification.
  const totp = await api(
    srv.baseUrl,
    `/api/better-auth/social/error?rt=${encodeURIComponent(rt)}&error=TWO_FACTOR_REQUIRED`,
  );
  assert.equal(totp.status, 302);
  assert.ok(
    totp.headers.get('location')?.startsWith('/auth/two-factor?rt='),
    `TWO_FACTOR_REQUIRED → central 2FA page, got ${totp.headers.get('location')}`,
  );
  assert.ok(
    totp.headers.get('location')?.includes(encodeURIComponent(rt)),
    '2FA page keeps the app return-to',
  );
});

test('replay: the same code consumed twice — second attempt fails', async () => {
  const rt = `https://${CANARY_HOST}/admin`;
  const cb = await runCentralSocialFlow(rt, plainUser.email);
  const landing = await fetch(cb.location as string, {
    headers: { cookie: cb.jar.header() },
    redirect: 'manual',
  });
  const consumeLocation = landing.headers.get('location');
  const first = await consumeOn(consumeLocation, CANARY_HOST);
  assert.equal(first.status, 302);
  assert.equal(first.location, rt);
  const consumeUrl = new URL(consumeLocation as string);
  const second = await hostGet(
    CANARY_HOST,
    `${consumeUrl.pathname}${consumeUrl.search}`,
  );
  assert.equal(second.status, 302, 'replay redirects');
  assert.ok(
    second.location?.includes('error=social_failed'),
    `replay lands on sign-in with an error, got ${second.location}`,
  );
  assert.ok(
    !second.setCookie.some((s) => s.includes('session_token')),
    'replay sets no session',
  );
});

test('wrong tenant: code for Canary consumed on Features fails', async () => {
  const rt = `https://${CANARY_HOST}/admin`;
  const cb = await runCentralSocialFlow(rt, plainUser.email);
  const landing = await fetch(cb.location as string, {
    headers: { cookie: cb.jar.header() },
    redirect: 'manual',
  });
  const consumeLocation = landing.headers.get('location');
  assert.ok(consumeLocation, 'landing redirected');
  const consumeUrl = new URL(consumeLocation);
  const wrong = await hostGet(
    FEATURES_HOST,
    `${consumeUrl.pathname}${consumeUrl.search}`,
  );
  assert.equal(wrong.status, 302);
  assert.ok(wrong.location?.includes('error=social_failed'));
  assert.ok(!wrong.setCookie.some((s) => s.includes('session_token')));
});

test('custom domain: consume on a registered custom host works', async () => {
  const rt = `https://${CUSTOM_HOST}/account`;
  const cb = await runCentralSocialFlow(rt, plainUser.email);
  const landing = await fetch(cb.location as string, {
    headers: { cookie: cb.jar.header() },
    redirect: 'manual',
  });
  const consumed = await consumeOn(landing.headers.get('location'), CUSTOM_HOST);
  assert.equal(consumed.status, 302);
  assert.equal(consumed.location, rt);
  assert.ok(consumed.setCookie.some((s) => s.includes('session_token')));
});

test('full flow: console return-to → landing → consume → plain operator session', async () => {
  const rt = `https://${CONSOLE_HOST}/login`;
  const cb = await runCentralSocialFlow(rt, plainUser.email);
  assert.equal(cb.status, 302, 'callback redirects to landing');
  assert.ok(cb.location?.includes('/social/landing?rt='));
  const landing = await fetch(cb.location as string, {
    headers: { cookie: cb.jar.header() },
    redirect: 'manual',
  });
  assert.equal(landing.status, 302, 'landing redirects to consume');
  assert.ok(
    landing.headers.get('location')?.includes('/social/consume?code='),
    `landing → consume URL, got ${landing.headers.get('location')}`,
  );
  assert.ok(
    landing.headers.get('location')?.includes(`rt=${encodeURIComponent(rt)}`),
    `landing → consume carries rt, got ${landing.headers.get('location')}`,
  );
  const consumed = await consumeOn(
    landing.headers.get('location'),
    CONSOLE_HOST,
  );
  assert.equal(consumed.status, 302, 'consume redirects to return-to');
  assert.equal(consumed.location, rt);
  const cookieNames = consumed.setCookie.map(
    (s) => s.split(';')[0].split('=')[0],
  );
  assert.ok(
    cookieNames.some((n) => n.includes('session_token')),
    `console session cookie set, got ${cookieNames.join(',')}`,
  );
  // The console session is live on the console host — and carries NO
  // activeOrganizationId (a console operator holds no org membership).
  const consoleJar = new Jar();
  consoleJar.addFrom(consumed.setCookie);
  const sess = await hostGet(
    CONSOLE_HOST,
    '/api/better-auth/get-session',
    consoleJar.header(),
  );
  assert.equal(sess.status, 200, sess.body);
  const sessJson = JSON.parse(sess.body) as Record<string, any>;
  assert.equal(sessJson.user?.email, plainUser.email);
  assert.ok(
    !sessJson.session?.activeOrganizationId,
    'console session has no active org',
  );
});

test('console code consumed on a tenant host fails', async () => {
  const rt = `https://${CONSOLE_HOST}/login`;
  const cb = await runCentralSocialFlow(rt, plainUser.email);
  const landing = await fetch(cb.location as string, {
    headers: { cookie: cb.jar.header() },
    redirect: 'manual',
  });
  const consumeLocation = landing.headers.get('location');
  assert.ok(consumeLocation, 'landing redirected');
  const consumeUrl = new URL(consumeLocation);
  const wrong = await hostGet(
    CANARY_HOST,
    `${consumeUrl.pathname}${consumeUrl.search}`,
  );
  assert.equal(wrong.status, 302);
  assert.ok(wrong.location?.includes('error=social_failed'));
  assert.ok(!wrong.setCookie.some((s) => s.includes('session_token')));
});

test('member session: org member gets activeOrganizationId', async () => {
  const rt = `https://${CANARY_HOST}/admin`;
  const cb = await runCentralSocialFlow(rt, memberUser.email);
  const landing = await fetch(cb.location as string, {
    headers: { cookie: cb.jar.header() },
    redirect: 'manual',
  });
  const consumed = await consumeOn(landing.headers.get('location'), CANARY_HOST);
  assert.equal(consumed.status, 302);
  assert.equal(consumed.location, rt);
  const tenantJar = new Jar();
  tenantJar.addFrom(consumed.setCookie);
  const sess = await hostGet(
    CANARY_HOST,
    '/api/better-auth/get-session',
    tenantJar.header(),
  );
  assert.equal(sess.status, 200, sess.body);
  const sessJson = JSON.parse(sess.body) as Record<string, any>;
  assert.equal(sessJson.session?.activeOrganizationId, CANARY_ORG);
});

test('expired code fails', async () => {
  const code = 'a'.repeat(64);
  await srv.prisma.socialHandoff.upsert({
    where: { codeHash: hashSocialHandoffCode(code) },
    update: { usedAt: null, userId: plainUser.userId, expiresAt: new Date(Date.now() - 1000) },
    create: {
      codeHash: hashSocialHandoffCode(code),
      userId: plainUser.userId,
      organizationId: CANARY_ORG,
      returnTo: `https://${CANARY_HOST}/admin`,
      expiresAt: new Date(Date.now() - 1000),
    },
  });
  const res = await hostGet(
    CANARY_HOST,
    `/api/better-auth/social/consume?code=${code}`,
  );
  assert.equal(res.status, 302);
  assert.ok(res.location?.includes('error=social_failed'));
  assert.ok(!res.setCookie.some((s) => s.includes('session_token')));
});

test('unknown code fails', async () => {
  const res = await hostGet(
    CANARY_HOST,
    `/api/better-auth/social/consume?code=${'b'.repeat(64)}`,
  );
  assert.equal(res.status, 302);
  assert.ok(res.location?.includes('error=social_failed'));
});

test('consume failure with a valid rt lands back on that surface (storefront /account)', async () => {
  const code = 'c'.repeat(64);
  await srv.prisma.socialHandoff.upsert({
    where: { codeHash: hashSocialHandoffCode(code) },
    update: { usedAt: null, userId: plainUser.userId, expiresAt: new Date(Date.now() - 1000) },
    create: {
      codeHash: hashSocialHandoffCode(code),
      userId: plainUser.userId,
      organizationId: CANARY_ORG,
      returnTo: `https://${CANARY_HOST}/account`,
      expiresAt: new Date(Date.now() - 1000),
    },
  });
  const rt = `https://${CANARY_HOST}/account`;
  const res = await hostGet(
    CANARY_HOST,
    `/api/better-auth/social/consume?code=${code}&rt=${encodeURIComponent(rt)}`,
  );
  assert.equal(res.status, 302);
  // Back on the storefront login — NOT the admin sign-in.
  assert.ok(res.location?.startsWith(rt), `got ${res.location}`);
  assert.ok(res.location?.includes('error=social_failed'));
  assert.ok(!res.setCookie.some((s) => s.includes('session_token')));
});

test('consume failure with a forged rt falls back to the admin sign-in', async () => {
  // The sweeper test below reuses code 'd' with a 60s TTL — a row left
  // over from a previous run could still be live and claimable, so
  // remove it first: this test needs the claim to fail deterministically.
  await srv.prisma.socialHandoff.deleteMany({
    where: { codeHash: hashSocialHandoffCode('d'.repeat(64)) },
  });
  const res = await hostGet(
    CANARY_HOST,
    `/api/better-auth/social/consume?code=${'d'.repeat(64)}&rt=${encodeURIComponent('https://evil.example/admin')}`,
  );
  assert.equal(res.status, 302);
  assert.equal(res.location, '/admin/sign-in?error=social_failed');
});

test('landing without a session redirects back with an error', async () => {
  const rt = `https://${CANARY_HOST}/admin`;
  const res = await api(
    srv.baseUrl,
    `/api/better-auth/social/landing?rt=${encodeURIComponent(rt)}`,
  );
  assert.equal(res.status, 302);
  assert.ok(res.headers.get('location')?.startsWith(rt));
  assert.ok(res.headers.get('location')?.includes('error=social_failed'));
});

test('error landing: TOTP goes to the 2FA page, other errors back to the tenant', async () => {
  const rt = `https://${CANARY_HOST}/admin`;
  const totp = await api(
    srv.baseUrl,
    `/api/better-auth/social/error?rt=${encodeURIComponent(rt)}&error=TWO_FACTOR_REQUIRED`,
  );
  assert.equal(totp.status, 302);
  assert.ok(
    totp.headers.get('location')?.startsWith('/auth/two-factor?rt='),
    `TWO_FACTOR_REQUIRED → central 2FA page, got ${totp.headers.get('location')}`,
  );
  const denied = await api(
    srv.baseUrl,
    `/api/better-auth/social/error?rt=${encodeURIComponent(rt)}&error=access_denied`,
  );
  assert.equal(denied.status, 302);
  assert.ok(denied.headers.get('location')?.startsWith(rt));
  assert.ok(denied.headers.get('location')?.includes('error=access_denied'));
  const forged = await api(
    srv.baseUrl,
    `/api/better-auth/social/error?rt=${encodeURIComponent('https://evil.example/admin')}&error=access_denied`,
  );
  assert.equal(forged.status, 400);
});

test('sweeper: deletes rows older than 30 days, keeps fresh rows', async () => {
  const oldCode = 'c'.repeat(64);
  const freshCode = 'd'.repeat(64);
  await srv.prisma.socialHandoff.upsert({
    where: { codeHash: hashSocialHandoffCode(oldCode) },
    update: {
      userId: plainUser.userId,
      expiresAt: new Date(Date.now() + 60_000),
      createdAt: new Date(Date.now() - 31 * 24 * 60 * 60 * 1000),
    },
    create: {
      codeHash: hashSocialHandoffCode(oldCode),
      userId: plainUser.userId,
      organizationId: CANARY_ORG,
      returnTo: `https://${CANARY_HOST}/admin`,
      expiresAt: new Date(Date.now() + 60_000),
      createdAt: new Date(Date.now() - 31 * 24 * 60 * 60 * 1000),
    },
  });
  await srv.prisma.socialHandoff.upsert({
    where: { codeHash: hashSocialHandoffCode(freshCode) },
    update: { userId: plainUser.userId, expiresAt: new Date(Date.now() + 60_000) },
    create: {
      codeHash: hashSocialHandoffCode(freshCode),
      userId: plainUser.userId,
      organizationId: CANARY_ORG,
      returnTo: `https://${CANARY_HOST}/admin`,
      expiresAt: new Date(Date.now() + 60_000),
    },
  });
  const deleted = await socialHandoffSweeper(srv.prisma);
  assert.equal(deleted, 1);
  assert.equal(
    await srv.prisma.socialHandoff.findUnique({
      where: { codeHash: hashSocialHandoffCode(oldCode) },
    }),
    null,
  );
  assert.ok(
    await srv.prisma.socialHandoff.findUnique({
      where: { codeHash: hashSocialHandoffCode(freshCode) },
    }),
  );
});

test('app-exchange: app code returns a session token usable on /get-session', async () => {
  const code = 'e'.repeat(64);
  await srv.prisma.socialHandoff.upsert({
    where: { codeHash: hashSocialHandoffCode(code) },
    update: {
      usedAt: null,
      expiresAt: new Date(Date.now() + 60_000),
      returnTo: 'app',
      organizationId: CONSOLE_SOCIAL_ORG_ID,
      userId: plainUser.userId,
    },
    create: {
      codeHash: hashSocialHandoffCode(code),
      userId: plainUser.userId,
      organizationId: CONSOLE_SOCIAL_ORG_ID,
      returnTo: 'app',
      expiresAt: new Date(Date.now() + 60_000),
    },
  });
  const res = await api(srv.baseUrl, '/api/better-auth/social/app-exchange', {
    body: { code },
  });
  assert.equal(res.status, 200, res.text);
  const token = String(res.json?.token ?? '');
  assert.ok(token.length > 10, 'token returned');
  // The token is the SIGNED session-cookie value (`token.signature`),
  // not the raw session token: BA reads the session cookie through
  // getSignedCookie, which rejects an unsigned value.
  assert.ok(token.includes('.'), 'token is signed (token.signature)');
  assert.equal(res.json?.cookieName, '__Secure-better-auth.session_token');
  assert.ok(
    res.setCookie.some((s) =>
      s.startsWith(`__Secure-better-auth.session_token=${token}`),
    ),
    'same signed value is also set as Set-Cookie',
  );
  assert.equal(res.json?.user?.email, plainUser.email);
  // The token is a live session on the central host, under the secure
  // cookie name the app sends it back as.
  const sess = await api(srv.baseUrl, '/api/better-auth/get-session', {
    headers: { cookie: `__Secure-better-auth.session_token=${token}` },
  });
  assert.equal(sess.status, 200, sess.text);
  assert.equal(sess.json?.user?.email, plainUser.email);
  // The session carries no active org — the app picks the org itself.
  assert.ok(!sess.json?.session?.activeOrganizationId);
  // Replay: the code is spent.
  const replay = await api(srv.baseUrl, '/api/better-auth/social/app-exchange', {
    body: { code },
  });
  assert.equal(replay.status, 400);
});

test('app-exchange: a web handoff code is rejected (and burned)', async () => {
  const code = 'f'.repeat(64);
  await srv.prisma.socialHandoff.upsert({
    where: { codeHash: hashSocialHandoffCode(code) },
    update: {
      usedAt: null,
      expiresAt: new Date(Date.now() + 60_000),
      returnTo: `https://${CANARY_HOST}/admin`,
      organizationId: CANARY_ORG,
      userId: plainUser.userId,
    },
    create: {
      codeHash: hashSocialHandoffCode(code),
      userId: plainUser.userId,
      organizationId: CANARY_ORG,
      returnTo: `https://${CANARY_HOST}/admin`,
      expiresAt: new Date(Date.now() + 60_000),
    },
  });
  const res = await api(srv.baseUrl, '/api/better-auth/social/app-exchange', {
    body: { code },
  });
  assert.equal(res.status, 400);
  // Burned: the web consume can no longer use it either.
  const consume = await hostGet(
    CANARY_HOST,
    `/api/better-auth/social/consume?code=${code}`,
  );
  assert.equal(consume.status, 302);
  assert.ok(consume.location?.includes('error=social_failed'));
});

test('app-exchange: malformed, unknown and expired codes are rejected', async () => {
  for (const bad of ['not-a-code', 'a'.repeat(63), 'g'.repeat(64)]) {
    const res = await api(srv.baseUrl, '/api/better-auth/social/app-exchange', {
      body: { code: bad },
    });
    assert.equal(res.status, 400, `rejected: ${bad}`);
  }
  const missing = await api(srv.baseUrl, '/api/better-auth/social/app-exchange', {
    body: {},
  });
  assert.equal(missing.status, 400);
  const code = '1'.repeat(64);
  await srv.prisma.socialHandoff.upsert({
    where: { codeHash: hashSocialHandoffCode(code) },
    update: { usedAt: null, userId: plainUser.userId, expiresAt: new Date(Date.now() - 1000) },
    create: {
      codeHash: hashSocialHandoffCode(code),
      userId: plainUser.userId,
      organizationId: CONSOLE_SOCIAL_ORG_ID,
      returnTo: 'app',
      expiresAt: new Date(Date.now() - 1000),
    },
  });
  const expired = await api(srv.baseUrl, '/api/better-auth/social/app-exchange', {
    body: { code },
  });
  assert.equal(expired.status, 400);
});

test('stale session cookie is cleared when the social 2FA challenge is minted', async () => {
  // Regression test (2026-12-01): Boss's console Google login failed
  // with 'TOTP not enabled' for EVERY code. His Android browser
  // already held a live session for ANOTHER account, and BA's
  // verifyTwoFactor prefers ctx.context.session over the two_factor
  // challenge cookie — so verify looked up the wrong user's
  // twoFactor row and threw TOTP_NOT_ENABLED before any code
  // comparison. The fix expires the stale session cookie when the
  // social session hook mints the challenge.
  //
  // User A: plain, keeps a live session (the "stale" session).
  const userA = await signUpAndIn(srv.baseUrl, 'stale-session-a');
  // User B: TOTP-enrolled (2FA on).
  const userB = await signUpAndIn(srv.baseUrl, 'stale-session-b');
  await srv.prisma.user.update({
    where: { id: userB.userId },
    data: { emailVerified: true },
  });
  const enable = await api(
    srv.baseUrl,
    '/api/better-auth/two-factor/enable',
    { body: { password: TEST_PASSWORD }, jar: userB.jar },
  );
  assert.equal(enable.status, 200, enable.text);
  const secret = totpSecretFromUri(String(enable.json?.totpURI ?? ''));
  const enrolled = await api(
    srv.baseUrl,
    '/api/better-auth/two-factor/verify-totp',
    { body: { code: totpCode(secret) }, jar: userB.jar },
  );
  assert.equal(enrolled.status, 200, enrolled.text);
  userB.jar.addFrom(enrolled.setCookie);
  await api(srv.baseUrl, '/api/better-auth/sign-out', {
    method: 'POST',
    jar: userB.jar,
  });

  // Run the fake-IdP social flow for user B, with user A's live
  // session cookie on the callback request — the browser state Boss had.
  async function callbackWithStaleSession(): Promise<{
    location: string | null;
    setCookie: string[];
  }> {
    setFakeIdpEmail(userB.email);
    const rt = `https://${CANARY_HOST}/admin`;
    const landingUrl = `${srv.baseUrl}/api/better-auth/social/landing?rt=${encodeURIComponent(rt)}`;
    const errorUrl = `${srv.baseUrl}/api/better-auth/social/error?rt=${encodeURIComponent(rt)}`;
    const start = await api(srv.baseUrl, '/api/better-auth/sign-in/social', {
      body: {
        provider: 'fakeidp',
        callbackURL: landingUrl,
        errorCallbackURL: errorUrl,
      },
    });
    assert.equal(start.status, 200, start.text);
    const authUrl = String(start.json?.url ?? '');
    const step1 = await fetch(authUrl, { redirect: 'manual' });
    assert.equal(step1.status, 302);
    const callbackUrl = step1.headers.get('location') ?? '';
    assert.ok(callbackUrl.includes('/callback/fakeidp'));
    const flowJar = new Jar();
    flowJar.addFrom(start.setCookie);
    const step2 = await fetch(callbackUrl, {
      headers: {
        cookie: [flowJar.header(), userA.jar.header()]
          .filter(Boolean)
          .join('; '),
      },
      redirect: 'manual',
    });
    assert.equal(step2.status, 302);
    return {
      location: step2.headers.get('location'),
      setCookie: step2.headers.getSetCookie?.() ?? [],
    };
  }

  const cb = await callbackWithStaleSession();
  // Challenge, not landing: the callback redirects to the error URL.
  assert.ok(
    cb.location?.includes('/social/error'),
    `callback → error URL, got ${cb.location}`,
  );
  // (a) THE FIX: the stale session cookie is expired on the challenge
  // response (Max-Age=0, empty value).
  const sessionCookie = cb.setCookie.find((sc) =>
    sc.includes('session_token=; Max-Age=0'),
  );
  assert.ok(
    sessionCookie,
    `challenge expires the session cookie, got ${JSON.stringify(cb.setCookie)}`,
  );
  assert.ok(
    /Max-Age=0/i.test(sessionCookie),
    `expired (Max-Age=0), got ${sessionCookie}`,
  );
  // The two_factor challenge cookie is set alongside it.
  assert.ok(
    cb.setCookie.some((sc) => sc.includes('two_factor=')),
    'two_factor challenge cookie set',
  );

  // (b) End to end, like a browser: the expired session cookie is
  // dropped, so verify-totp sees only the challenge cookie — and the
  // correct code signs user B in.
  const challengeJar = new Jar();
  challengeJar.addFrom(cb.setCookie);
  assert.ok(
    !challengeJar.has('session_token'),
    'stale session dropped from the jar',
  );
  const ok = await api(
    srv.baseUrl,
    '/api/better-auth/two-factor/verify-totp',
    { body: { code: totpCode(secret) }, jar: challengeJar },
  );
  assert.equal(ok.status, 200, ok.text);

  // (c) Mechanism control: with the stale session cookie present,
  // verify-totp throws TOTP_NOT_ENABLED — the exact failure Boss hit.
  // Mint a fresh challenge, then verify with BOTH cookies.
  const cb2 = await callbackWithStaleSession();
  const freshJar = new Jar();
  freshJar.addFrom(cb2.setCookie);
  const shadowed = await api(
    srv.baseUrl,
    '/api/better-auth/two-factor/verify-totp',
    {
      body: { code: totpCode(secret) },
      headers: { cookie: `${freshJar.header()}; ${userA.jar.header()}` },
    },
  );
  assert.equal(shadowed.status, 400, shadowed.text);
  assert.equal(shadowed.json?.code, 'TOTP_NOT_ENABLED');
});
