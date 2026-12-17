import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  readAuthDrizzleFlags,
  useDrizzleAuthAdapter,
} from '../src/database/flags.js';

test('defaults fail to Prisma (flag OFF prep)', () => {
  assert.equal(useDrizzleAuthAdapter({}), false);
  assert.deepEqual(readAuthDrizzleFlags({}), {
    masterEnabled: false,
    closures: { 'auth.adapter': false },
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
