// Packet 37 batch F: unit proof for the staging session-preservation
// harness guards + phase sequence (mock fetch; no network, no staging).
// The embedded-PG preservation proof stays in
// auth-session-preservation.test.ts; this locks the operator harness
// that re-runs the same sequence on the real staging host.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  runPhase,
  validateEnv,
  type ProofState,
} from '../proof/staging-session-preservation.js';

const logLine = (adapter: string) =>
  JSON.stringify({
    msg: 'auth.database.adapter',
    adapter,
    closures: { 'auth.adapter': adapter === 'drizzle' },
  });

const baseEnv = (adapter: string) => ({
  AUTH_STAGING_PROOF_CONFIRM: 'staging-session-preservation',
  AUTH_STAGING_BASE_URL: 'https://auth-staging.example.test',
  AUTH_STAGING_ALLOWED_HOST: 'auth-staging.example.test',
  AUTH_STAGING_ADAPTER_LOG_LINE: logLine(adapter),
  AUTH_STAGING_PROOF_EMAIL: 'proof@example.test',
  AUTH_STAGING_PROOF_PASSWORD: 'not-a-real-password',
});

test('guards fail closed', () => {
  assert.throws(() => validateEnv({}, 'baseline-prisma'), /CONFIRM/);
  assert.throws(
    () =>
      validateEnv(
        { ...baseEnv('prisma'), AUTH_STAGING_ALLOWED_HOST: 'other.example.test' },
        'baseline-prisma',
      ),
    /ALLOWED_HOST/,
  );
  assert.throws(
    () =>
      validateEnv(
        { ...baseEnv('prisma'), AUTH_STAGING_BASE_URL: 'http://auth-staging.example.test' },
        'baseline-prisma',
      ),
    /https/,
  );
  // Wrong adapter for the phase (flip not done / rollback not done).
  assert.throws(() => validateEnv(baseEnv('drizzle'), 'baseline-prisma'), /requires prisma/);
  assert.throws(() => validateEnv(baseEnv('prisma'), 'verify-drizzle'), /requires drizzle/);
  assert.throws(
    () =>
      validateEnv(
        { ...baseEnv('prisma'), AUTH_STAGING_BASE_URL: 'https://user:pw@auth-staging.example.test' },
        'baseline-prisma',
      ),
    /credentials/,
  );
});

function mockFetch() {
  let signIns = 0;
  const sessions = new Map<string, { token: string; expiresAt: string }>();
  const seen: string[] = [];
  const fetchFn = (async (input: string, init?: RequestInit) => {
    const path = new URL(input).pathname + new URL(input).search;
    seen.push(path);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    if (path === '/health') return Response.json({ status: 'ok' });
    if (path === '/api/better-auth/sign-in/email') {
      signIns += 1;
      const token = `token-${signIns}`;
      sessions.set(`better-auth.session_token=${token}`, {
        token,
        expiresAt: '2026-12-25T00:00:00.000Z',
      });
      return new Response(JSON.stringify({ token }), {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'set-cookie': `better-auth.session_token=${token}; Path=/; HttpOnly`,
        },
      });
    }
    if (path.startsWith('/api/better-auth/get-session')) {
      assert.ok(path.includes('disableCookieCache=true'), 'DB-forced read');
      const s = sessions.get(headers.cookie ?? '');
      if (!s) return Response.json(null, { status: 200 });
      return Response.json({
        session: { token: s.token, expiresAt: s.expiresAt, userId: 'u1' },
        user: { id: 'u1', email: 'proof@example.test' },
      });
    }
    if (path === '/api/better-auth/sign-out') return Response.json({ success: true });
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
  return { fetchFn, seen };
}

test('phase sequence: prisma mint -> drizzle verify -> rollback verify -> cleanup', async () => {
  const { fetchFn } = mockFetch();
  let state: ProofState | null = null;
  const io = {
    readState: () => {
      if (!state) throw new Error('no state');
      return state;
    },
    writeState: (s: ProofState) => {
      state = s;
    },
    deleteState: () => {
      state = null;
    },
  };
  const out1 = await runPhase('baseline-prisma', baseEnv('prisma'), fetchFn, io);
  assert.match(out1, /PASS baseline-prisma/);
  assert.ok(!out1.includes('token-1'), 'token never printed');
  // Out of order: rollback before drizzle verify must refuse.
  await assert.rejects(
    runPhase('verify-rollback', baseEnv('prisma'), fetchFn, io),
    /out of order/,
  );
  const out2 = await runPhase('verify-drizzle', baseEnv('drizzle'), fetchFn, io);
  assert.match(out2, /PASS verify-drizzle/);
  const out3 = await runPhase('verify-rollback', baseEnv('prisma'), fetchFn, io);
  assert.match(out3, /PASS verify-rollback/);
  const out4 = await runPhase('cleanup', baseEnv('prisma'), fetchFn, io);
  assert.match(out4, /PASS cleanup/);
  assert.equal(state, null);
});
