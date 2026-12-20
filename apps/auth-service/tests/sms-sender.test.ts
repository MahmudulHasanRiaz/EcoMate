// Unit tests for the phone-OTP SMS sender (src/sms-sender.ts).
// No database, no network — serviceTables/registry/fetch are fakes.
// Run: node --import tsx --test tests/sms-sender.test.ts
//
// The sender is the SMS-burn gate: the phone-number plugin issues a
// code for ANY number with no user check (BA 1.7.28 routes.mjs), so
// the sender must refuse to spend an SMS unless tenant + user +
// membership all resolve — and never throw, never log the code or the
// full phone number.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SMS_OTP_MESSAGE,
  clearCapturedSms,
  createSmsSender,
  getCapturedSms,
  maskPhone,
  type SmsSender,
} from '../src/sms-sender.js';
import type { AuthServiceConfig } from '../src/config.js';
import type { TenantRegistry } from '../src/tenant-registry.js';

const PHONE = '+8801712345678';
const CODE = '482917';

function makeConfig(smsMode: 'live' | 'test'): AuthServiceConfig {
  return {
    smsMode,
    platformApiUrl: 'http://platform.test/api',
    internalServiceSecret: 'secret',
  } as AuthServiceConfig;
}

function makeServiceTables(
  user: { id: string } | null,
  member: { id: string } | null,
) {
  // Drizzle mock: direct-reads chains select().from(table).where()
  // .limit(1); the first chain answers the user lookup, the second
  // the member lookup (sms-sender gate order).
  const queue = [user, member];
  const chain: any = {
    from: () => chain,
    where: () => chain,
    limit: async () => {
      const row = queue.shift();
      return row ? [row] : [];
    },
  };
  const authDb: any = {
    withDrizzle: async (fn: any) => fn({ select: () => chain }),
  };
  return { authDb };
}

function makeRegistry(tenantId: string | null) {
  return {
    getTenantIdForHost: async () => tenantId,
  } as unknown as TenantRegistry;
}

function makeSender(opts: {
  smsMode: 'live' | 'test';
  user?: { id: string } | null;
  member?: { id: string } | null;
  tenantId?: string | null;
  fetchFn?: typeof fetch;
}): { sender: SmsSender; calls: unknown[] } {
  const calls: unknown[] = [];
  const fetchFn =
    opts.fetchFn ??
    (async (_url: string | URL, init?: RequestInit) => {
      calls.push({ url: String(_url), init });
      return { ok: true, status: 200 } as Response;
    });
  const sender = createSmsSender({
    config: makeConfig(opts.smsMode),
    // Explicit null must stay null (a missing user/member) — `??`
    // would turn it into the default, hiding the gate under test.
    serviceTables: makeServiceTables(
      opts.user === undefined ? { id: 'user_1' } : opts.user,
      opts.member === undefined ? { id: 'mem_1' } : opts.member,
    ),
    registry: makeRegistry(opts.tenantId === undefined ? 'org_1' : opts.tenantId),
    fetchFn: fetchFn as typeof fetch,
  });
  return { sender, calls };
}

test('maskPhone hides the middle digits, keeps the shape', () => {
  assert.equal(maskPhone('+8801712345678'), '+88017****678');
  assert.equal(maskPhone('01712345678'), '+01712****678');
  assert.equal(maskPhone('x'), '****');
});

test('SMS_OTP_MESSAGE is short ASCII English (1 segment, machine-generated)', () => {
  const message = SMS_OTP_MESSAGE(CODE);
  assert.ok(message.includes(CODE), 'message carries the code');
  assert.ok(message.length <= 160, `message is 1 GSM segment (${message.length} chars)`);
  assert.ok(/^[\x20-\x7E]*$/.test(message), 'message is pure ASCII');
});

test('test mode captures the OTP and never calls fetch', async () => {
  clearCapturedSms();
  const { sender, calls } = makeSender({ smsMode: 'test' });
  await sender.sendPhoneOtp(PHONE, CODE, 'https://canary.faah.net');
  assert.equal(calls.length, 0, 'no HTTP in test mode');
  const captured = getCapturedSms();
  assert.equal(captured.length, 1);
  assert.equal(captured[0]?.phoneNumber, PHONE);
  assert.equal(captured[0]?.code, CODE);
  assert.equal(captured[0]?.tenantId, 'org_1');
  clearCapturedSms();
});

test('unresolvable tenant sends nothing (no fetch, no capture)', async () => {
  clearCapturedSms();
  const { sender, calls } = makeSender({ smsMode: 'test', tenantId: null });
  await sender.sendPhoneOtp(PHONE, CODE, 'https://unknown.example');
  assert.equal(calls.length, 0);
  assert.equal(getCapturedSms().length, 0);
});

test('missing Origin sends nothing — the tenant cannot be resolved', async () => {
  clearCapturedSms();
  const { sender, calls } = makeSender({ smsMode: 'test' });
  await sender.sendPhoneOtp(PHONE, CODE, undefined);
  assert.equal(calls.length, 0);
  assert.equal(getCapturedSms().length, 0);
});

test('unknown phone number sends nothing', async () => {
  clearCapturedSms();
  const { sender, calls } = makeSender({ smsMode: 'test', user: null });
  await sender.sendPhoneOtp(PHONE, CODE, 'https://canary.faah.net');
  assert.equal(calls.length, 0);
  assert.equal(getCapturedSms().length, 0);
});

test('user who is not a member of the tenant sends nothing', async () => {
  clearCapturedSms();
  const { sender, calls } = makeSender({ smsMode: 'test', member: null });
  await sender.sendPhoneOtp(PHONE, CODE, 'https://canary.faah.net');
  assert.equal(calls.length, 0);
  assert.equal(getCapturedSms().length, 0);
});

test('live mode POSTs the metered relay with tenantId + reference', async () => {
  const { sender, calls } = makeSender({ smsMode: 'live' });
  await sender.sendPhoneOtp(PHONE, CODE, 'https://canary.faah.net');
  assert.equal(calls.length, 1);
  const call = calls[0] as { url: string; init: RequestInit };
  assert.equal(call.url, 'http://platform.test/api/internal/saas-sms/send');
  assert.equal(call.init.method, 'POST');
  assert.equal(
    (call.init.headers as Record<string, string>)['authorization'],
    'Bearer secret',
  );
  const body = JSON.parse(String(call.init.body)) as Record<string, unknown>;
  assert.equal(body['tenantId'], 'org_1');
  assert.equal(body['to'], PHONE);
  assert.equal(body['message'], SMS_OTP_MESSAGE(CODE));
  assert.match(String(body['reference']), /^[0-9a-f-]{36}$/, 'reference is a UUID');
});

test('live mode never throws when the relay rejects or the network fails', async () => {
  const rejecting = makeSender({
    smsMode: 'live',
    fetchFn: (async () => ({ ok: false, status: 503 }) as Response) as typeof fetch,
  });
  await rejecting.sender.sendPhoneOtp(PHONE, CODE, 'https://canary.faah.net');

  const throwing = makeSender({
    smsMode: 'live',
    fetchFn: (async () => {
      throw new Error('network down');
    }) as typeof fetch,
  });
  await throwing.sender.sendPhoneOtp(PHONE, CODE, 'https://canary.faah.net');
});

test('live mode never throws when the user lookup fails', async () => {
  const serviceTables = {
    authDb: {
      withDrizzle: async () => {
        throw new Error('db down');
      },
    },
  } as any;
  const sender = createSmsSender({
    config: makeConfig('live'),
    serviceTables,
    registry: makeRegistry('org_1'),
    fetchFn: (async () => ({ ok: true, status: 200 }) as Response) as typeof fetch,
  });
  await sender.sendPhoneOtp(PHONE, CODE, 'https://canary.faah.net');
});
