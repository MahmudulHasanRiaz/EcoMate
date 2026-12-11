// Phone OTP login via the phone-number plugin + SMS sender.
// Ports 4323 (server) + 4336 (fake platform-api registry). Run with: npm test
//
// Rate-limit budgets in this file (single in-process server, one shared
// per-path bucket — no client IP is resolvable in tests, see helpers):
//   POST /phone-number/send-otp — plugin 3/60 s: exactly 3 calls
//     (member success, unknown phone, invalid format).
//   POST /phone-number/verify — customRule 10/60 s: exactly 3 calls
//     (wrong code, correct code, unknown phone).
//   Per-IP sign-in pacing (server.ts): 2 failed verifies < the 10/60 s
//     block threshold; the success test runs between them and resets the
//     counter. The non-member gate is covered at unit level
//     (tests/sms-sender.test.ts) so it costs no send budget here.
//
// The fake registry stands in for platform-api
// GET /internal/tenants/registry: it maps the test server's own host
// (127.0.0.1:4323) to org_phone-test, so the SMS sender resolves the
// tenant from the request Origin exactly as it does in production.
// AUTH_SMS_MODE=test (forced by the harness) captures the OTP
// in-process instead of sending a real SMS.
import http from 'node:http';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  api,
  Jar,
  signUpAndIn,
  startTestServer,
  type TestServer,
} from './helpers.js';
import { clearCapturedSms, getCapturedSms } from '../src/sms-sender.js';

const PORT = 4323;
const REGISTRY_PORT = 4336;
const INTERNAL_SECRET = 'test-phone-otp-internal-secret';
// Per-run unique ids: the suite shares one scratch DB across runs and
// never cleans up (same convention as testEmail), so a fixed phone
// number / org id would collide with a previous run's rows on the
// @unique phoneNumber column.
const RUN_SUFFIX = String(Date.now()).slice(-8);
const ORG_ID = `org_phone-test-${RUN_SUFFIX}`;
const PHONE = `+88017${RUN_SUFFIX}`;
const UNKNOWN_PHONE = `+88019${RUN_SUFFIX}`;

process.env['INTERNAL_SERVICE_SECRET'] = INTERNAL_SECRET;
process.env['AUTH_PLATFORM_API_URL'] = `http://127.0.0.1:${REGISTRY_PORT}`;

let srv: TestServer;
let fakeRegistry: http.Server;
let userId: string;

const fakeRegistryHandler = (
  req: http.IncomingMessage,
  res: http.ServerResponse,
) => {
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
        tenants: [
          {
            id: ORG_ID,
            slug: 'phone-test-store',
            hosts: [`127.0.0.1:${PORT}`],
          },
        ],
      }),
    );
    return;
  }
  res.writeHead(404);
  res.end();
};

test.before(async () => {
  fakeRegistry = http.createServer(fakeRegistryHandler);
  await new Promise<void>((resolve) => {
    fakeRegistry.listen(REGISTRY_PORT, '127.0.0.1', () => resolve());
  });
  srv = await startTestServer(PORT);
  clearCapturedSms();
  const user = await signUpAndIn(srv.baseUrl, `phone-${Date.now()}`);
  userId = user.userId;
  // Mirror a migrated tenant user: verified email + a BD phone number.
  await srv.prisma.user.update({
    where: { id: userId },
    data: { emailVerified: true, phoneNumber: PHONE },
  });
  await srv.prisma.organization.create({
    data: {
      id: ORG_ID,
      name: 'Phone Test Store',
      slug: `phone-test-store-${Date.now()}`,
      createdAt: new Date(),
    },
  });
  await srv.prisma.member.create({
    data: {
      id: `mem_phone_${Date.now()}`,
      userId,
      organizationId: ORG_ID,
      role: 'owner',
      createdAt: new Date(),
    },
  });
});

test.after(async () => {
  await srv.close();
  await new Promise<void>((resolve) => {
    fakeRegistry.close(() => resolve());
  });
});

function lastCapturedCode(): string {
  const found = getCapturedSms().at(-1);
  assert.ok(found, 'expected a captured SMS');
  assert.equal(found.phoneNumber, PHONE);
  assert.equal(found.tenantId, ORG_ID, 'tenant resolved from the Origin');
  assert.match(found.code, /^\d{6}$/, 'OTP is 6 digits');
  return found.code;
}

test('send-otp to a member captures a 6-digit code for the right tenant', async () => {
  const send = await api(srv.baseUrl, '/api/better-auth/phone-number/send-otp', {
    body: { phoneNumber: PHONE },
  });
  assert.equal(send.status, 200, send.text);
  assert.equal(send.json?.message, 'code sent');
  assert.equal(getCapturedSms().length, 1);
  lastCapturedCode();
});

test('send-otp to an unknown phone answers success but sends nothing', async () => {
  const before = getCapturedSms().length;
  const send = await api(srv.baseUrl, '/api/better-auth/phone-number/send-otp', {
    body: { phoneNumber: UNKNOWN_PHONE },
  });
  assert.equal(send.status, 200, send.text);
  assert.equal(
    getCapturedSms().length,
    before,
    'anti-enumeration: no SMS spent on an unknown number',
  );
});

test('send-otp rejects a non-BD number before issuing a code', async () => {
  const send = await api(srv.baseUrl, '/api/better-auth/phone-number/send-otp', {
    body: { phoneNumber: '+15551234567' },
  });
  assert.equal(send.status, 400, send.text);
});

test('verify with a wrong code fails', async () => {
  const code = lastCapturedCode();
  const wrong = code[0] === '9' ? `0${code.slice(1)}` : `9${code.slice(1)}`;
  const verify = await api(srv.baseUrl, '/api/better-auth/phone-number/verify', {
    body: { phoneNumber: PHONE, code: wrong },
  });
  assert.equal(verify.status, 400, verify.text);
});

test('verify with the captured code signs in and marks the number verified', async () => {
  const code = lastCapturedCode();
  const jar = new Jar();
  const verify = await api(srv.baseUrl, '/api/better-auth/phone-number/verify', {
    body: { phoneNumber: PHONE, code },
    jar,
  });
  assert.equal(verify.status, 200, verify.text);
  assert.equal(verify.json?.status, true);
  assert.ok(verify.json?.user, 'verify returns the user');
  assert.equal(verify.json?.user?.id, userId);
  jar.addFrom(verify.setCookie);
  assert.ok(jar.has('session_token'), 'OTP verify sets a session cookie');

  const session = await api(srv.baseUrl, '/api/better-auth/get-session', { jar });
  assert.equal(session.status, 200, session.text);
  assert.equal(session.json?.user?.id, userId);

  const user = await srv.prisma.user.findUnique({ where: { id: userId } });
  assert.equal(user?.phoneNumberVerified, true);
});

test('verify for an unknown phone fails and creates no user', async () => {
  const verify = await api(srv.baseUrl, '/api/better-auth/phone-number/verify', {
    body: { phoneNumber: UNKNOWN_PHONE, code: '123456' },
  });
  assert.equal(verify.status, 400, verify.text);
  const created = await srv.prisma.user.findFirst({
    where: { phoneNumber: UNKNOWN_PHONE },
  });
  assert.equal(created, null, 'OTP verify must never auto-create a user');
});
