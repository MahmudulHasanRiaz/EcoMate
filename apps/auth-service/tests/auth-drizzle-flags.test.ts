import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  readAuthDrizzleFlags,
  useDrizzleAuthAdapter,
  useDrizzleAuthClosure,
} from '../src/database/flags.js';

const ALL_OFF = {
  'auth.adapter': false,
  'auth.social-handoff': false,
  'auth.impersonation-handoff': false,
  'auth.login-lockout': false,
  'auth.direct-reads': false,
  'auth.internal-writes': false,
  'auth.org-limits': false,
};

test('defaults fail to Prisma (flag OFF prep)', () => {
  assert.equal(useDrizzleAuthAdapter({}), false);
  assert.deepEqual(readAuthDrizzleFlags({}), {
    masterEnabled: false,
    closures: ALL_OFF,
  });
});

test('closure alone without master stays off', () => {
  assert.equal(
    useDrizzleAuthAdapter({ AUTH_DRIZZLE_CLOSURE_AUTH_ADAPTER: 'true' }),
    false,
  );
  assert.equal(
    useDrizzleAuthAdapter({ AUTH_DRIZZLE_CLOSURES: 'auth.adapter' }),
    false,
  );
  assert.equal(
    useDrizzleAuthClosure('auth.login-lockout', {
      AUTH_DRIZZLE_CLOSURE_AUTH_LOGIN_LOCKOUT: 'true',
    }),
    false,
  );
});

test('master + closure env enables', () => {
  assert.equal(
    useDrizzleAuthAdapter({
      AUTH_DRIZZLE_DATABASE_ENABLED: 'true',
      AUTH_DRIZZLE_CLOSURE_AUTH_ADAPTER: 'true',
    }),
    true,
  );
});

test('master + closures list enables', () => {
  assert.equal(
    useDrizzleAuthAdapter({
      AUTH_DRIZZLE_DATABASE_ENABLED: 'true',
      AUTH_DRIZZLE_CLOSURES: 'auth.adapter',
    }),
    true,
  );
});

test('service-table closures flip independently', () => {
  const flags = readAuthDrizzleFlags({
    AUTH_DRIZZLE_DATABASE_ENABLED: 'true',
    AUTH_DRIZZLE_CLOSURES: 'auth.social-handoff, auth.login-lockout',
  });
  assert.deepEqual(flags.closures, {
    'auth.adapter': false,
    'auth.social-handoff': true,
    'auth.impersonation-handoff': false,
    'auth.login-lockout': true,
    'auth.direct-reads': false,
  'auth.internal-writes': false,
  'auth.org-limits': false,
  });
  assert.equal(
    useDrizzleAuthClosure('auth.impersonation-handoff', {
      AUTH_DRIZZLE_DATABASE_ENABLED: 'true',
      AUTH_DRIZZLE_CLOSURE_AUTH_IMPERSONATION_HANDOFF: 'true',
    }),
    true,
  );
});

test('garbled values fail to Prisma', () => {
  for (const v of ['TRUE', '1', 'yes', ' true', '']) {
    assert.equal(
      useDrizzleAuthAdapter({
        AUTH_DRIZZLE_DATABASE_ENABLED: v,
        AUTH_DRIZZLE_CLOSURE_AUTH_ADAPTER: 'true',
      }),
      false,
      v,
    );
  }
});
