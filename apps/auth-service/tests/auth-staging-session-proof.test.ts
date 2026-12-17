// Packet 37 batch F unit proof for the staging session-preservation
// harness, hardened packet 39 batch E (mock fetch; no network, no
// staging). Embedded-PG preservation proof stays in
// auth-session-preservation.test.ts; this locks the operator harness
// that re-runs the same sequence on the real staging host: full
// fresh boot-line attestation, restart proof via strictly increasing
// boot ts, one-closure-at-a-time pin, tampered-cookie negative
// control, cleanup revocation proof, atomic 0600 state file.
import assert from 'node:assert/strict';
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  statSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  appendEvidenceFile,
  KNOWN_CLOSURES,
  parseState,
  readStateFile,
  runPhase,
  validateEnv,
  writeStateFile,
  type EvidenceRecord,
  type ProofState,
} from '../proof/staging-session-preservation.js';

const NOW = Date.parse('2026-12-18T00:00:00.000Z');
const bootAt = (offsetMs: number) => new Date(NOW + offsetMs).toISOString();

const logLine = (
  adapter: string,
  offsetMs = -60_000,
  closures: Record<string, boolean> = Object.fromEntries(
    KNOWN_CLOSURES.map((c) => [c, c === 'auth.adapter' && adapter === 'drizzle']),
  ),
) =>
  JSON.stringify({
    ts: bootAt(offsetMs),
    level: 'info',
    service: 'auth-service',
    msg: 'auth.database.adapter',
    adapter,
    closures,
  });

const baseEnv = (adapter: string, offsetMs = -60_000) => ({
  AUTH_STAGING_PROOF_CONFIRM: 'staging-session-preservation',
  AUTH_STAGING_BASE_URL: 'https://auth-staging.example.test',
  AUTH_STAGING_ALLOWED_HOST: 'auth-staging.example.test',
  AUTH_STAGING_ADAPTER_LOG_LINE: logLine(adapter, offsetMs),
  AUTH_STAGING_PROOF_EMAIL: 'proof@example.test',
  AUTH_STAGING_PROOF_PASSWORD: 'proof-password',
});

test('guards fail closed', () => {
  assert.throws(() => validateEnv({}, 'baseline-prisma', NOW), /CONFIRM/);
  assert.throws(
    () =>
      validateEnv(
        { ...baseEnv('prisma'), AUTH_STAGING_ALLOWED_HOST: 'other.example.test' },
        'baseline-prisma', NOW),
    /ALLOWED_HOST/,
  );
  assert.throws(
    () =>
      validateEnv(
        { ...baseEnv('prisma'), AUTH_STAGING_BASE_URL: 'http://auth-staging.example.test' },
        'baseline-prisma', NOW),
    /https/,
  );
  assert.throws(() => validateEnv(baseEnv('drizzle'), 'baseline-prisma', NOW), /requires prisma/);
  assert.throws(() => validateEnv(baseEnv('prisma'), 'verify-drizzle', NOW), /requires drizzle/);
  assert.throws(
    () =>
      validateEnv(
        { ...baseEnv('prisma'), AUTH_STAGING_BASE_URL: 'https://user:pw@auth-staging.example.test' },
        'baseline-prisma', NOW),
    /credentials/,
  );
});

test('39E guards: stale/trimmed boot line, other closure ON, prod host', () => {
  const at = (env: ReturnType<typeof baseEnv>) =>
    runPhase('baseline-prisma', env, (async () => {
      throw new Error('must not fetch');
    }) as typeof fetch, {
      readState: () => { throw new Error('no state'); },
      writeState: () => undefined,
      deleteState: () => undefined,
    }, { nowMs: NOW });
  // Trimmed line (37F doc example shape) no longer passes.
  return (async () => {
    await assert.rejects(
      at({ ...baseEnv('prisma'), AUTH_STAGING_ADAPTER_LOG_LINE: JSON.stringify({ msg: 'auth.database.adapter', adapter: 'prisma', closures: { 'auth.adapter': false } }) }),
      /full logger line|exactly the 7/,
    );
    // Stale boot line (>24h) = replayed attestation.
    await assert.rejects(at(baseEnv('prisma', -25 * 3600_000)), /older than 24h/);
    // Future boot line.
    await assert.rejects(at(baseEnv('prisma', 3600_000)), /in the future/);
    // Another closure ON confounds the adapter proof.
    const closures = Object.fromEntries(KNOWN_CLOSURES.map((c) => [c, c === 'auth.direct-reads']));
    await assert.rejects(
      at({ ...baseEnv('prisma'), AUTH_STAGING_ADAPTER_LOG_LINE: logLine('prisma', -60_000, closures) }),
      /auth\.direct-reads.*one closure at a time/,
    );
    // Unknown closure key.
    await assert.rejects(
      at({ ...baseEnv('prisma'), AUTH_STAGING_ADAPTER_LOG_LINE: logLine('prisma', -60_000, { ...Object.fromEntries(KNOWN_CLOSURES.map((c) => [c, false])), 'auth.unknown': false }) }),
      /exactly the 7/,
    );
    // Prod-shaped host refused even when allowlisted.
    await assert.rejects(
      at({
        ...baseEnv('prisma'),
        AUTH_STAGING_BASE_URL: 'https://auth-prod.example.test',
        AUTH_STAGING_ALLOWED_HOST: 'auth-prod.example.test',
      }),
      /looks like production/,
    );
  })();
});

function mockFetch(
  opts: { signOutRevokes?: boolean; dropSecureAfterFirst?: boolean } = {},
) {
  let signIns = 0;
  const sessions = new Map<string, { token: string; expiresAt: string }>();
  const seen: string[] = [];
  const fetchFn = (async (input: string, init?: RequestInit) => {
    const path = new URL(input).pathname + new URL(input).search;
    seen.push(path);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    if (path === '/health') return Response.json({ status: 'ok', db: 'ok' });
    if (path === '/api/better-auth/sign-in/email') {
      signIns += 1;
      const token = `token-${signIns}`;
      sessions.set(`better-auth.session_token=${token}.sig`, {
        token,
        expiresAt: new Date(NOW + 7 * 24 * 3600_000).toISOString(),
      });
      return new Response(JSON.stringify({ token }), {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'set-cookie': `better-auth.session_token=${token}.sig; Path=/; HttpOnly; Path=/; HttpOnly${opts.dropSecureAfterFirst && signIns > 1 ? '' : '; Secure'}; SameSite=Lax`,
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
    if (path === '/api/better-auth/sign-out') {
      if (opts.signOutRevokes !== false) sessions.delete(headers.cookie ?? '');
      return Response.json({ success: true });
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
  return { fetchFn, seen, sessions };
}

function memIo() {
  let state: ProofState | null = null;
  return {
    io: {
      readState: () => {
        if (!state) throw new Error('no state');
        return state;
      },
      writeState: (s: ProofState) => { state = s; },
      deleteState: () => { state = null; },
    },
    get: () => state,
    set: (s: ProofState | null) => { state = s; },
  };
}

test('phase sequence: prisma mint -> drizzle verify -> rollback -> cleanup revokes', async () => {
  const { fetchFn } = mockFetch();
  const m = memIo();
  const out1 = await runPhase('baseline-prisma', baseEnv('prisma', -180_000), fetchFn, m.io, { nowMs: NOW });
  assert.match(out1, /PASS baseline-prisma/);
  assert.ok(!out1.includes('token-1'), 'token never printed');
  await assert.rejects(
    runPhase('verify-rollback', baseEnv('prisma', -120_000), fetchFn, m.io, { nowMs: NOW }),
    /out of order/,
  );
  // Same boot ts as baseline = no restart happened; refused.
  await assert.rejects(
    runPhase('verify-drizzle', baseEnv('drizzle', -180_000), fetchFn, m.io, { nowMs: NOW }),
    /not after previous phase boot ts/,
  );
  const out2 = await runPhase('verify-drizzle', baseEnv('drizzle', -120_000), fetchFn, m.io, { nowMs: NOW });
  assert.match(out2, /PASS verify-drizzle.*tampered=rejected/);
  const out3 = await runPhase('verify-rollback', baseEnv('prisma', -60_000), fetchFn, m.io, { nowMs: NOW });
  assert.match(out3, /PASS verify-rollback.*tampered=rejected/);
  const out4 = await runPhase('cleanup', baseEnv('prisma'), fetchFn, m.io, { nowMs: NOW });
  assert.match(out4, /PASS cleanup.*revocation verified/);
  assert.equal(m.get(), null);
});

test('cleanup: already-dead session deletes state; unrevoked keeps state', async () => {
  const dead = mockFetch();
  const m1 = memIo();
  await runPhase('baseline-prisma', baseEnv('prisma', -60_000), dead.fetchFn, m1.io, { nowMs: NOW });
  dead.sessions.clear();
  const out = await runPhase('cleanup', baseEnv('prisma'), dead.fetchFn, m1.io, { nowMs: NOW });
  assert.match(out, /already unresolved/);
  assert.equal(m1.get(), null);

  const stuck = mockFetch({ signOutRevokes: false });
  const m2 = memIo();
  await runPhase('baseline-prisma', baseEnv('prisma', -60_000), stuck.fetchFn, m2.io, { nowMs: NOW });
  await assert.rejects(
    runPhase('cleanup', baseEnv('prisma'), stuck.fetchFn, m2.io, { nowMs: NOW }),
    /revocation FAILED/,
  );
  assert.ok(m2.get(), 'state kept when revocation unproven');
});

test('state parse + atomic 0600 write, symlink refused', async () => {
  const { fetchFn } = mockFetch();
  const m = memIo();
  await runPhase('baseline-prisma', baseEnv('prisma', -60_000), fetchFn, m.io, { nowMs: NOW });
  const state = m.get()!;
  assert.equal(parseState(state).phase, 'baseline-prisma');
  assert.throws(() => parseState({ ...state, tokenSha256: 'zz' }), /tokenSha256 malformed/);
  assert.throws(() => parseState({ ...state, bootTs: undefined }), /bootTs/);
  assert.throws(() => parseState({ ...state, cookie: 'other=1' }), /session_token/);

  const dir = mkdtempSync(join(tmpdir(), 'p39e-state-'));
  const path = join(dir, 'state.json');
  writeStateFile(path, state);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(readStateFile(path).tokenSha256, state.tokenSha256);
  // Overwrite keeps 0600 (rename, not in-place mode-ignored write).
  writeStateFile(path, { ...state, phase: 'verify-drizzle' });
  assert.equal(statSync(path).mode & 0o777, 0o600);
  const link = join(dir, 'link.json');
  symlinkSync(path, link);
  assert.throws(() => writeStateFile(link, state), /symlink/);
  assert.throws(() => readStateFile(link), /symlink/);
});

test('40F preflight: env+boot+health only, no sign-in, no state', async () => {
  const { fetchFn, seen } = mockFetch();
  const m = memIo();
  const evidence: EvidenceRecord[] = [];
  const io = { ...m.io, appendEvidence: (r: EvidenceRecord) => evidence.push(r) };
  const out = await runPhase(
    'preflight',
    { ...baseEnv('prisma', -60_000), AUTH_STAGING_EXPECT_ADAPTER: 'prisma' },
    fetchFn,
    io,
    { nowMs: NOW },
  );
  assert.match(out, /PASS preflight.*adapter=prisma.*state=untouched/);
  assert.deepEqual(seen, ['/health'], 'preflight must not sign in');
  assert.equal(m.get(), null);
  assert.equal(evidence.length, 1);
  assert.equal(evidence[0].tokenSha256, null);
  // Expect-adapter mismatch / missing fails before any fetch beyond guards.
  await assert.rejects(
    runPhase('preflight', { ...baseEnv('prisma'), AUTH_STAGING_EXPECT_ADAPTER: 'drizzle' }, fetchFn, io, { nowMs: NOW }),
    /requires drizzle/,
  );
  await assert.rejects(
    runPhase('preflight', baseEnv('prisma'), fetchFn, io, { nowMs: NOW }),
    /AUTH_STAGING_EXPECT_ADAPTER/,
  );
});

test('40F evidence JSONL redacted + cookie-attrs flip pin + state v2', async () => {
  const { fetchFn } = mockFetch();
  const m = memIo();
  const evidence: EvidenceRecord[] = [];
  const io = { ...m.io, appendEvidence: (r: EvidenceRecord) => evidence.push(r) };
  await runPhase('baseline-prisma', baseEnv('prisma', -180_000), fetchFn, io, { nowMs: NOW });
  assert.equal(m.get()!.version, 2);
  assert.match(m.get()!.cookieAttrs, /session_token\[httponly;path=\//);
  assert.throws(
    () => parseState({ ...m.get()!, version: 1 }),
    /version != 2/,
  );
  await runPhase('verify-drizzle', baseEnv('drizzle', -120_000), fetchFn, io, { nowMs: NOW });
  await runPhase('verify-rollback', baseEnv('prisma', -60_000), fetchFn, io, { nowMs: NOW });
  await runPhase('cleanup', baseEnv('prisma'), fetchFn, io, { nowMs: NOW });
  assert.deepEqual(
    evidence.map((e) => [e.phase, e.adapterAttested]),
    [
      ['baseline-prisma', 'prisma'],
      ['verify-drizzle', 'drizzle'],
      ['verify-rollback', 'prisma'],
      ['cleanup', null],
    ],
  );
  const blob = JSON.stringify(evidence);
  assert.ok(!blob.includes('token-'), 'evidence never carries token/cookie');
  assert.ok(!blob.includes('proof@example.test'), 'evidence never carries email');

  const dir = mkdtempSync(join(tmpdir(), 'p40f-evidence-'));
  const path = join(dir, 'evidence.jsonl');
  for (const r of evidence) appendEvidenceFile(path, r);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(readFileSync(path, 'utf8').trim().split('\n').length, 4);
  const link = join(dir, 'link.jsonl');
  symlinkSync(path, link);
  assert.throws(() => appendEvidenceFile(link, evidence[0]), /symlink/);

  // Cookie security attributes changing across the flip fails proof.
  const bad = mockFetch({ dropSecureAfterFirst: true });
  const m2 = memIo();
  await runPhase('baseline-prisma', baseEnv('prisma', -120_000), bad.fetchFn, m2.io, { nowMs: NOW });
  await assert.rejects(
    runPhase('verify-drizzle', baseEnv('drizzle', -60_000), bad.fetchFn, m2.io, { nowMs: NOW }),
    /missing Secure|cookie attributes changed/,
  );
});

test('40F state parent dir must be private (not group/world-writable)', async () => {
  const { fetchFn } = mockFetch();
  const m = memIo();
  await runPhase('baseline-prisma', baseEnv('prisma', -60_000), fetchFn, m.io, { nowMs: NOW });
  const dir = mkdtempSync(join(tmpdir(), 'p40f-state-'));
  chmodSync(dir, 0o777);
  assert.throws(
    () => writeStateFile(join(dir, 'state.json'), m.get()!),
    /group\/world-writable/,
  );
  chmodSync(dir, 0o700);
  writeStateFile(join(dir, 'state.json'), m.get()!);
  assert.equal(statSync(join(dir, 'state.json')).mode & 0o777, 0o600);
});
