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
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  appendEvidenceFile,
  assertDistinctPaths,
  checkEvidencePath,
  checkStatePath,
  KNOWN_CLOSURES,
  parseState,
  readStateFile,
  runPhase,
  stateFileExists,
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
  opts: {
    signOutRevokes?: boolean;
    dropSecureAfterFirst?: boolean;
    mintExpiresAt?: string;
    signInStatus?: number;
    mintAttrs?: string | string[];
    bodyToken?: string;
    sessionUserId?: string;
  } = {},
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
      sessions.set(`__Secure-better-auth.session_token=${token}.sig`, {
        token,
        expiresAt:
          opts.mintExpiresAt ??
          new Date(NOW + 7 * 24 * 3600_000).toISOString(),
      });
      // 46 F: register the mint under its actual cookie pair too,
      // so self-revocation of an oddly-named mint is testable.
      for (const sc of Array.isArray(opts.mintAttrs) ? opts.mintAttrs : [opts.mintAttrs ?? '']) {
        const pair = sc.split(';')[0].trim();
        // 47 F: an empty/clearing pair is not a live session.
        if (/session_token=./.test(pair)) {
          const entry = [...sessions.values()][sessions.size - 1];
          sessions.delete(`__Secure-better-auth.session_token=${token}.sig`);
          sessions.set(pair, entry);
        }
      }
      const headers = new Headers({ 'content-type': 'application/json' });
      for (const sc of Array.isArray(opts.mintAttrs)
        ? opts.mintAttrs
        : [
            opts.mintAttrs ??
              `__Secure-better-auth.session_token=${token}.sig; Max-Age=604800; Path=/; HttpOnly${opts.dropSecureAfterFirst && signIns > 1 ? '' : '; Secure'}; SameSite=Lax`,
          ]) {
        headers.append('set-cookie', sc);
      }
      // 54 F: real BA sign-in/email success shape.
      return new Response(JSON.stringify({
        redirect: false,
        token: opts.bodyToken ?? token,
        user: { id: 'u1', email: 'proof@example.test' },
      }), {
        status: opts.signInStatus ?? 200,
        headers,
      });
    }
    if (path.startsWith('/api/better-auth/get-session')) {
      assert.ok(path.includes('disableCookieCache=true'), 'DB-forced read');
      // Resolve by the session_token pair, like a real server
      // (46 F: replay may also carry session_data).
      const pair = (headers.cookie ?? '').split('; ').find((c) => c.includes('session_token='));
      const s = pair ? sessions.get(pair) : undefined;
      if (!s) return Response.json(null, { status: 200 });
      return Response.json({
        session: {
          token: s.token,
          expiresAt: s.expiresAt,
          userId: opts.sessionUserId ?? 'u1',
        },
        user: { id: 'u1', email: 'proof@example.test' },
      });
    }
    if (path === '/api/better-auth/sign-out') {
      const pair = (headers.cookie ?? '').split('; ').find((c) => c.includes('session_token='));
      if (opts.signOutRevokes !== false && pair) sessions.delete(pair);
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
  const { fetchFn, sessions } = mockFetch();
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
  assert.match(out2, /PASS verify-drizzle.*tampered=rejected baselineSessionRevokedUnderDrizzle=true/);
  // 44 F: baseline session revoked under Drizzle, not orphaned live
  // when state was overwritten — only the fresh mint remains.
  assert.equal(sessions.size, 1, 'no live baseline residue after verify-drizzle');
  const out3 = await runPhase('verify-rollback', baseEnv('prisma', -60_000), fetchFn, m.io, { nowMs: NOW });
  assert.match(out3, /PASS verify-rollback.*tampered=rejected/);
  const out4 = await runPhase('cleanup', baseEnv('prisma'), fetchFn, m.io, { nowMs: NOW });
  assert.match(out4, /PASS cleanup.*revocation verified/);
  assert.equal(m.get(), null);
  assert.equal(sessions.size, 0, 'sequence leaves zero live sessions');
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
    /missing Secure.*minted session revoked.*baseline session already revoked/,
  );
  assert.equal(bad.sessions.size, 0, 'failed flip mint + baseline both revoked');
});

test('40F state parent dir must be private (not group/world-writable)', async () => {
  const { fetchFn } = mockFetch();
  const m = memIo();
  await runPhase('baseline-prisma', baseEnv('prisma', -60_000), fetchFn, m.io, { nowMs: NOW });
  const dir = mkdtempSync(join(tmpdir(), 'p40f-state-'));
  chmodSync(dir, 0o777);
  assert.throws(
    () => writeStateFile(join(dir, 'state.json'), m.get()!),
    /not private/,
  );
  // 42 F: readable-but-not-writable (0755) is refused too (0700).
  chmodSync(dir, 0o755);
  assert.throws(
    () => writeStateFile(join(dir, 'state.json'), m.get()!),
    /not private.*chmod 700/,
  );
  chmodSync(dir, 0o700);
  writeStateFile(join(dir, 'state.json'), m.get()!);
  assert.equal(statSync(join(dir, 'state.json')).mode & 0o777, 0o600);
});

test('42F baseline refuses to overwrite existing state, before any fetch', async () => {
  const { fetchFn, seen } = mockFetch();
  const m = memIo();
  await runPhase('baseline-prisma', baseEnv('prisma', -60_000), fetchFn, m.io, { nowMs: NOW });
  const io = { ...m.io, stateExists: () => m.get() !== null };
  const before = seen.length;
  await assert.rejects(
    runPhase('baseline-prisma', baseEnv('prisma', -30_000), fetchFn, io, { nowMs: NOW }),
    /already exists; refusing to overwrite/,
  );
  assert.equal(seen.length, before, 'no health/sign-in before the refusal');
  assert.equal(m.get()!.phase, 'baseline-prisma', 'original state untouched');
});

test('42F cleanup identity pin: swapped token refused, no sign-out', async () => {
  const { fetchFn, seen } = mockFetch();
  const m = memIo();
  await runPhase('baseline-prisma', baseEnv('prisma', -60_000), fetchFn, m.io, { nowMs: NOW });
  m.set({ ...m.get()!, tokenSha256: '0'.repeat(64) });
  await assert.rejects(
    runPhase('cleanup', baseEnv('prisma'), fetchFn, m.io, { nowMs: NOW }),
    /identity does not match state.*state kept/,
  );
  assert.ok(m.get(), 'state kept');
  assert.ok(!seen.some((x) => x.includes('sign-out')), 'never signs out a session it did not mint');
});

test('42F permissions enforced on read/evidence, paths pre-checked', async () => {
  const { fetchFn } = mockFetch();
  const m = memIo();
  await runPhase('baseline-prisma', baseEnv('prisma', -60_000), fetchFn, m.io, { nowMs: NOW });
  const dir = mkdtempSync(join(tmpdir(), 'p42f-perms-'));
  chmodSync(dir, 0o700);
  const statePath = join(dir, 'state.json');
  assert.equal(stateFileExists(statePath), false);
  writeStateFile(statePath, m.get()!);
  assert.equal(stateFileExists(statePath), true);
  chmodSync(statePath, 0o644);
  assert.throws(() => readStateFile(statePath), /group\/world-accessible.*chmod 600/);
  chmodSync(statePath, 0o600);
  assert.equal(readStateFile(statePath).phase, 'baseline-prisma');
  // Evidence: pre-check creates 0600; open mode / open dir refused.
  const evPath = join(dir, 'evidence.jsonl');
  checkEvidencePath(evPath);
  assert.equal(statSync(evPath).mode & 0o777, 0o600);
  chmodSync(evPath, 0o640);
  assert.throws(() => checkEvidencePath(evPath), /group\/world-accessible/);
  assert.throws(
    () => appendEvidenceFile(evPath, { ts: bootAt(0), phase: 'preflight', host: 'h', adapterAttested: null, bootTs: null, tokenSha256: null, expiresAt: null, result: 'PASS' }),
    /group\/world-accessible/,
  );
  chmodSync(evPath, 0o600);
  chmodSync(dir, 0o755);
  assert.throws(() => checkStatePath(statePath), /not private/);
  assert.throws(() => checkEvidencePath(evPath), /not private/);
  assert.throws(() => readStateFile(statePath), /not private/);
  chmodSync(dir, 0o700);
});

test('42F state cookie strictness, ISO boot ts, minted-in-future', async () => {
  const { fetchFn } = mockFetch();
  const m = memIo();
  await runPhase('baseline-prisma', baseEnv('prisma', -120_000), fetchFn, m.io, { nowMs: NOW });
  const st = m.get()!;
  assert.throws(() => parseState({ ...st, cookie: `${st.cookie}\r\nX-Injected: 1` }), /control characters/);
  assert.throws(() => parseState({ ...st, cookie: `${st.cookie}; better-auth.session_token=other.sig` }), /exactly one session_token/);
  assert.throws(() => parseState({ ...st, cookie: `${st.cookie}; other=1` }), /exactly one session_token/);
  // 43 F: cookieAttrs must describe the cookie, data entry included.
  assert.equal(parseState({ ...st, cookie: `${st.cookie}; __Secure-better-auth.session_data=cache`, cookieAttrs: `${st.cookieAttrs} __Secure-better-auth.session_data[httponly;path=/;samesite=lax;secure]` }).phase, 'baseline-prisma');
  // Non-ISO boot ts is never a real logger line.
  const line = JSON.parse(baseEnv('prisma').AUTH_STAGING_ADAPTER_LOG_LINE);
  assert.throws(
    () => validateEnv({ ...baseEnv('prisma'), AUTH_STAGING_ADAPTER_LOG_LINE: JSON.stringify({ ...line, ts: 'Dec 18 2026' }) }, 'baseline-prisma', NOW),
    /ts missing\/unparseable/,
  );
  m.set({ ...st, mintedAt: new Date(NOW + 3600_000).toISOString() });
  await assert.rejects(
    runPhase('verify-drizzle', baseEnv('drizzle', -60_000), fetchFn, m.io, { nowMs: NOW }),
    /mintedAt is in the future/,
  );
});

test('42F evidence failure after mint says do-not-rerun, state advanced', async () => {
  const { fetchFn } = mockFetch();
  const m = memIo();
  const io = {
    ...m.io,
    stateExists: () => m.get() !== null,
    appendEvidence: () => { throw new Error('disk full'); },
  };
  await assert.rejects(
    runPhase('baseline-prisma', baseEnv('prisma', -60_000), fetchFn, io, { nowMs: NOW }),
    /evidence append failed after baseline-prisma.*do NOT re-run/,
  );
  assert.ok(m.get(), 'state advanced despite evidence failure');
  await assert.rejects(
    runPhase('baseline-prisma', baseEnv('prisma', -30_000), fetchFn, io, { nowMs: NOW }),
    /refusing to overwrite/,
  );
});

test('43F unresolved shape strict: 401/HTML/{} never fake dead/revoked', async () => {
  // BA session-less get-session is 200 + bare JSON null ONLY. Each
  // shape below used to count as unresolved: cleanup deleted state
  // and printed PASS while the session could still be live.
  for (const forced of [
    () => Response.json({ message: 'unauthorized' }, { status: 401 }),
    () => new Response('<html>maintenance</html>', { status: 200 }),
    () => Response.json({}, { status: 200 }),
    () => Response.json({ session: null, user: null }, { status: 200 }),
  ]) {
    const { fetchFn } = mockFetch();
    const m = memIo();
    await runPhase('baseline-prisma', baseEnv('prisma', -60_000), fetchFn, m.io, { nowMs: NOW });
    const wrapped = (async (input: string, init?: RequestInit) => {
      if (String(input).includes('/get-session')) return forced();
      return fetchFn(input, init);
    }) as typeof fetch;
    await assert.rejects(
      runPhase('cleanup', baseEnv('prisma'), wrapped, m.io, { nowMs: NOW }),
      // 46 F: the HTML shape now trips the JSON content-type pin
      // first; same fail-closed outcome, state kept either way.
      /only 200 bare-null counts as unresolved; state kept|non-JSON content-type; state kept/,
    );
    assert.ok(m.get(), 'state kept: dead/revoked not proven');
  }
});

test('43F expired mint refused, strict timestamps, dup data, attrs pin', async () => {
  const expired = mockFetch({
    mintExpiresAt: new Date(NOW - 1000).toISOString(),
  });
  const m1 = memIo();
  await assert.rejects(
    runPhase('baseline-prisma', baseEnv('prisma', -60_000), expired.fetchFn, m1.io, { nowMs: NOW }),
    /already-expired session.*no state written/,
  );
  assert.equal(m1.get(), null);
  assert.equal(expired.sessions.size, 0, 'expired mint self-revoked, no residue');

  const { fetchFn } = mockFetch();
  const m = memIo();
  await runPhase('baseline-prisma', baseEnv('prisma', -120_000), fetchFn, m.io, { nowMs: NOW });
  const st = m.get()!;
  // Slack / calendar-invalid timestamps fail closed (state + boot).
  assert.throws(() => parseState({ ...st, mintedAt: 'Dec 18 2026' }), /mintedAt/);
  assert.throws(
    () => parseState({ ...st, expiresAt: '2026-02-30T00:00:00.000Z' }),
    /expiresAt/,
  );
  const line = JSON.parse(baseEnv('prisma').AUTH_STAGING_ADAPTER_LOG_LINE);
  assert.throws(
    () => validateEnv({ ...baseEnv('prisma'), AUTH_STAGING_ADAPTER_LOG_LINE: JSON.stringify({ ...line, ts: '2026-02-30T00:00:00.000Z' }) }, 'baseline-prisma', NOW),
    /ts missing\/unparseable/,
  );
  // Duplicate session_data replay + attrs not describing the cookie.
  assert.throws(
    () => parseState({
      ...st,
      cookie: `${st.cookie}; better-auth.session_data=a; better-auth.session_data=b`,
      cookieAttrs: `${st.cookieAttrs} better-auth.session_data[httponly]`,
    }),
    /exactly one session_token/,
  );
  assert.throws(
    () => parseState({ ...st, cookieAttrs: `${st.cookieAttrs}\nPASS forged` }),
    /cookieAttrs malformed/,
  );
  assert.throws(
    () => parseState({ ...st, cookieAttrs: 'better-auth.session_data[httponly]' }),
    /cookieAttrs malformed/,
  );
});

test('43F failed state write leaves no live-cookie tmp residue', async () => {
  const { fetchFn } = mockFetch();
  const m = memIo();
  await runPhase('baseline-prisma', baseEnv('prisma', -60_000), fetchFn, m.io, { nowMs: NOW });
  const dir = mkdtempSync(join(tmpdir(), 'p43f-tmp-'));
  chmodSync(dir, 0o700);
  const blocked = join(dir, 'state.json');
  mkdirSync(blocked); // rename tmp -> existing dir fails
  assert.throws(() => writeStateFile(blocked, m.get()!));
  assert.deepEqual(readdirSync(dir), ['state.json'], 'no .tmp residue');
});

test('44F failed mint / state-write self-revokes; expiry window pinned', async () => {
  // Absurd expiry (30d vs 7d config): refused, mint revoked.
  const absurd = mockFetch({
    mintExpiresAt: new Date(NOW + 30 * 24 * 3600_000).toISOString(),
  });
  const m1 = memIo();
  await assert.rejects(
    runPhase('baseline-prisma', baseEnv('prisma', -60_000), absurd.fetchFn, m1.io, { nowMs: NOW }),
    /beyond the 7d session config window.*minted session revoked/,
  );
  assert.equal(m1.get(), null);
  assert.equal(absurd.sessions.size, 0);

  // State write fails after mint: session revoked, not orphaned.
  const { fetchFn, sessions } = mockFetch();
  const m2 = memIo();
  const io = {
    ...m2.io,
    writeState: () => { throw new Error('disk full'); },
  };
  await assert.rejects(
    runPhase('baseline-prisma', baseEnv('prisma', -60_000), fetchFn, io, { nowMs: NOW }),
    /state write failed after baseline mint.*minted session revoked/,
  );
  assert.equal(sessions.size, 0, 'unrecorded mint revoked');
});

test('44F state exact keys + state/evidence paths must differ', async () => {
  const { fetchFn } = mockFetch();
  const m = memIo();
  await runPhase('baseline-prisma', baseEnv('prisma', -60_000), fetchFn, m.io, { nowMs: NOW });
  assert.throws(
    () => parseState({ ...m.get()!, smuggled: 'x' }),
    /not exactly the harness-written set/,
  );
  const dir = mkdtempSync(join(tmpdir(), 'p44f-paths-'));
  chmodSync(dir, 0o700);
  const statePath = join(dir, 'state.json');
  writeStateFile(statePath, m.get()!);
  assert.throws(() => assertDistinctPaths(statePath, statePath), /different files/);
  const link = join(dir, 'evidence.jsonl');
  symlinkSync(statePath, link);
  assert.throws(() => assertDistinctPaths(statePath, link), /different files/);
  assertDistinctPaths(statePath, join(dir, 'other.jsonl'));
});

test('44F verify-drizzle baseline revocation failure keeps state, retryable', async () => {
  const { fetchFn, sessions } = mockFetch();
  const m = memIo();
  await runPhase('baseline-prisma', baseEnv('prisma', -120_000), fetchFn, m.io, { nowMs: NOW });
  // Sign-out endpoint broken under Drizzle: preservation passed but
  // baseline revocation unproven — phase must fail BEFORE minting
  // fresh, state still records the (live) baseline session.
  const broken = (async (input: string, init?: RequestInit) => {
    if (String(input).includes('/sign-out')) {
      return Response.json({ message: 'boom' }, { status: 500 });
    }
    return fetchFn(input, init);
  }) as typeof fetch;
  await assert.rejects(
    runPhase('verify-drizzle', baseEnv('drizzle', -60_000), broken, m.io, { nowMs: NOW }),
    /baseline \(under drizzle\) sign-out status 500.*state kept/,
  );
  assert.equal(m.get()!.phase, 'baseline-prisma', 'state not advanced');
  assert.equal(sessions.size, 1, 'no fresh mint before baseline revocation');
  // Retry with sign-out restored completes the phase.
  const out = await runPhase('verify-drizzle', baseEnv('drizzle', -60_000), fetchFn, m.io, { nowMs: NOW });
  assert.match(out, /PASS verify-drizzle/);
  assert.equal(sessions.size, 1, 'only fresh mint live after retry');
});

test('45F non-200 sign-in carrying a session cookie self-revokes', async () => {
  for (const status of [500, 302]) {
    const bad = mockFetch({ signInStatus: status });
    const m = memIo();
    await assert.rejects(
      runPhase('baseline-prisma', baseEnv('prisma', -60_000), bad.fetchFn, m.io, { nowMs: NOW }),
      /carried a session cookie; minted session revoked/,
    );
    assert.equal(m.get(), null);
    assert.equal(bad.sessions.size, 0, `status ${status} mint not orphaned`);
  }
  // Body token != cookie-resolved session token: mixed response.
  const mixed = mockFetch({ bodyToken: 'token-other' });
  const m2 = memIo();
  await assert.rejects(
    runPhase('baseline-prisma', baseEnv('prisma', -60_000), mixed.fetchFn, m2.io, { nowMs: NOW }),
    /body token does not match.*minted session revoked/,
  );
  assert.equal(mixed.sessions.size, 0);
  // Short-of-7d mint expiry: different session policy, refused.
  const short = mockFetch({
    mintExpiresAt: new Date(NOW + 24 * 3600_000).toISOString(),
  });
  const m3 = memIo();
  await assert.rejects(
    runPhase('baseline-prisma', baseEnv('prisma', -60_000), short.fetchFn, m3.io, { nowMs: NOW }),
    /short of the 7d session config window.*minted session revoked/,
  );
  assert.equal(short.sessions.size, 0);
});

test('45F cookie attrs pinned to config at mint, session_data too', async () => {
  const cases: [string | string[], RegExp][] = [
    ['better-auth.session_token=token-1.sig; Max-Age=604800; Path=/api; HttpOnly; Secure; SameSite=Lax', /Path is not \//],
    ['better-auth.session_token=token-1.sig; Max-Age=604800; Path=/; HttpOnly; Secure; SameSite=None', /SameSite is not Lax/],
    ['better-auth.session_token=token-1.sig; Max-Age=604800; Path=/; HttpOnly; Secure; SameSite=Lax; Domain=example.test', /Domain scope/],
    // session_data without Secure used to pass (only token checked).
    // 47 F: prefixed names so the case still isolates Secure.
    [['__Secure-better-auth.session_token=token-1.sig; Max-Age=604800; Path=/; HttpOnly; Secure; SameSite=Lax', '__Secure-better-auth.session_data=cache; Max-Age=300; Path=/; HttpOnly; SameSite=Lax'], /session_data cookie missing Secure/],
  ];
  for (const [mintAttrs, want] of cases) {
    const bad = mockFetch({ mintAttrs });
    const m = memIo();
    await assert.rejects(
      runPhase('baseline-prisma', baseEnv('prisma', -60_000), bad.fetchFn, m.io, { nowMs: NOW }),
      want,
    );
    assert.equal(m.get(), null);
    assert.equal(bad.sessions.size, 0, 'bad-attrs mint revoked');
  }
});

test('45F boot line exact keys + mixed get-session identity fails', async () => {
  const line = JSON.parse(baseEnv('prisma').AUTH_STAGING_ADAPTER_LOG_LINE);
  assert.throws(
    () => validateEnv(
      { ...baseEnv('prisma'), AUTH_STAGING_ADAPTER_LOG_LINE: JSON.stringify({ ...line, pid: 123 }) },
      'baseline-prisma', NOW),
    /not exactly the logger-written set/,
  );
  const mixed = mockFetch({ sessionUserId: 'u2' });
  const m = memIo();
  await assert.rejects(
    runPhase('baseline-prisma', baseEnv('prisma', -60_000), mixed.fetchFn, m.io, { nowMs: NOW }),
    /user\.id != session\.userId.*WARNING minted session could NOT be proven revoked/,
  );
  assert.equal(m.get(), null);
  // Sign-out still attempted despite the unprovable pre-check.
  assert.equal(mixed.sessions.size, 0);
});

test('46F cookie lifetime + exact names/attrs; dont_remember/chunked refused', async () => {
  const good =
    'better-auth.session_token=token-1.sig; Max-Age=604800; Path=/; HttpOnly; Secure; SameSite=Lax';
  const cases: [string | string[], RegExp][] = [
    // Max-Age was excluded + unchecked: 0/short/absent all passed
    // while a browser dropped the cookie at once / on close.
    ['better-auth.session_token=token-1.sig; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax', /Max-Age=0 is not the configured 604800s/],
    ['better-auth.session_token=token-1.sig; Max-Age=3600; Path=/; HttpOnly; Secure; SameSite=Lax', /Max-Age=3600 is not the configured/],
    ['better-auth.session_token=token-1.sig; Path=/; HttpOnly; Secure; SameSite=Lax', /Max-Age=\(absent\) is not the configured/],
    [[good, 'better-auth.session_data=cache; Max-Age=604800; Path=/; HttpOnly; Secure; SameSite=Lax'], /session_data cookie Max-Age=604800 is not the configured 300s/],
    // Conflicting duplicates: includes() + sorted fingerprint used
    // to pass Path=/api;Path=/ and SameSite=None;SameSite=Lax.
    ['better-auth.session_token=token-1.sig; Max-Age=604800; Path=/api; Path=/; HttpOnly; Secure; SameSite=Lax', /duplicate attributes/],
    ['better-auth.session_token=token-1.sig; Max-Age=604800; Path=/; HttpOnly; Secure; SameSite=None; SameSite=Lax', /duplicate attributes/],
    // Unknown attr BA never emits (Expires in the past included).
    [`${good}; Partitioned`, /unexpected attribute partitioned/],
    [`${good}; Expires=Thu, 01 Jan 1970 00:00:00 GMT`, /unexpected attribute expires/],
    // Arbitrary prefix is not the configured cookie name.
    ['evil.session_token=token-1.sig; Max-Age=604800; Path=/; HttpOnly; Secure; SameSite=Lax', /unexpected session cookie name/],
    // dont-remember browser-session mint + chunked cache cookie
    // used to be silently dropped from the replay.
    [[good, 'better-auth.dont_remember=true; Path=/; HttpOnly; Secure; SameSite=Lax'], /dont_remember \(browser-session mint\)/],
    [[good, 'better-auth.session_data.0=chunk; Max-Age=300; Path=/; HttpOnly; Secure; SameSite=Lax'], /chunked .*session_data\.0/],
  ];
  for (const [mintAttrs, want] of cases) {
    const bad = mockFetch({ mintAttrs });
    const m = memIo();
    await assert.rejects(
      runPhase('baseline-prisma', baseEnv('prisma', -60_000), bad.fetchFn, m.io, { nowMs: NOW }),
      want,
    );
    assert.equal(m.get(), null);
    assert.equal(bad.sessions.size, 0, 'bad-lifetime mint revoked');
  }
  // Emptied dont_remember (BA clearing a prior one) + __Secure-
  // prefixed real names pass.
  const ok = mockFetch({
    mintAttrs: [
      '__Secure-better-auth.session_token=token-1.sig; Max-Age=604800; Path=/; HttpOnly; Secure; SameSite=Lax',
      '__Secure-better-auth.session_data=cache; Max-Age=300; Path=/; HttpOnly; Secure; SameSite=Lax',
      '__Secure-better-auth.dont_remember=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax',
    ],
  });
  // Mock resolves only its own cookie key; point it at the
  // __Secure- pair the harness will replay.
  const okFetch = (async (input: string, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    if (String(input).includes('/get-session') || String(input).includes('/sign-out')) {
      const pair = (headers.cookie ?? '').split('; ').find((c) => c.includes('session_token='));
      if (pair && !ok.sessions.has(pair)) {
        const s = [...ok.sessions.values()][0];
        if (s) ok.sessions.set(pair, s);
      }
    }
    return ok.fetchFn(input, init);
  }) as typeof fetch;
  const mOk = memIo();
  const out = await runPhase('baseline-prisma', baseEnv('prisma', -60_000), okFetch, mOk.io, { nowMs: NOW });
  assert.match(out, /PASS baseline-prisma/);
});

test('46F JSON content-type pin: text null / HTML never fake unresolved or mint', async () => {
  // Cleanup against a proxy answering text/plain `null`: used to
  // count as bare-null dead, state deleted, session possibly live.
  const { fetchFn, sessions } = mockFetch();
  const m = memIo();
  await runPhase('baseline-prisma', baseEnv('prisma', -60_000), fetchFn, m.io, { nowMs: NOW });
  const textNull = (async (input: string, init?: RequestInit) => {
    if (String(input).includes('/get-session')) {
      return new Response('null', { status: 200, headers: { 'content-type': 'text/plain' } });
    }
    return fetchFn(input, init);
  }) as typeof fetch;
  await assert.rejects(
    runPhase('cleanup', baseEnv('prisma'), textNull, m.io, { nowMs: NOW }),
    /non-JSON content-type; state kept/,
  );
  assert.ok(m.get(), 'state kept');
  assert.equal(sessions.size, 1, 'session not falsely declared dead');
  // 200 HTML sign-in still carrying a session cookie: self-revoked.
  const html = mockFetch();
  const htmlFetch = (async (input: string, init?: RequestInit) => {
    const res = await html.fetchFn(input, init);
    if (String(input).includes('/sign-in/email')) {
      const headers = new Headers(res.headers);
      headers.set('content-type', 'text/html');
      return new Response('<html>maintenance</html>', { status: 200, headers });
    }
    return res;
  }) as typeof fetch;
  const m2 = memIo();
  await assert.rejects(
    runPhase('baseline-prisma', baseEnv('prisma', -60_000), htmlFetch, m2.io, { nowMs: NOW }),
    /status 200 non-JSON.*carried a session cookie; minted session revoked/,
  );
  assert.equal(html.sessions.size, 0, 'HTML-mint not orphaned');
});

test('46F tamper flips token part too; prod<N>/prd hosts; field types', async () => {
  // Adapter resolving an unknown TOKEN (first-char flip) while
  // rejecting a bad signature (last-char flip) used to pass.
  const { fetchFn } = mockFetch();
  const m = memIo();
  await runPhase('baseline-prisma', baseEnv('prisma', -120_000), fetchFn, m.io, { nowMs: NOW });
  const laxToken = (async (input: string, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    if (
      String(input).includes('/get-session') &&
      (headers.cookie ?? '').includes('session_token=Aoken-1.sig')
    ) {
      return Response.json({
        session: {
          token: 'token-1',
          expiresAt: new Date(NOW + 7 * 24 * 3600_000).toISOString(),
          userId: 'u1',
        },
        user: { id: 'u1', email: 'proof@example.test' },
      });
    }
    return fetchFn(input, init);
  }) as typeof fetch;
  await assert.rejects(
    runPhase('verify-drizzle', baseEnv('drizzle', -60_000), laxToken, m.io, { nowMs: NOW }),
    /tampered cookie \(first char\) resolved/,
  );
  assert.equal(m.get()!.phase, 'baseline-prisma', 'state not advanced');
  // Prod-shaped widening: prod2/prd refused even when allowlisted.
  for (const host of ['auth-prod2.example.test', 'auth-prd.example.test']) {
    assert.throws(
      () => validateEnv(
        { ...baseEnv('prisma'), AUTH_STAGING_BASE_URL: `https://${host}`, AUTH_STAGING_ALLOWED_HOST: host },
        'baseline-prisma', NOW),
      /looks like production/,
    );
  }
  // Numeric token in get-session: clean fail-closed, mint revoked
  // attempt made (sign-out), no sha256 TypeError escape.
  const numeric = mockFetch();
  const numericFetch = (async (input: string, init?: RequestInit) => {
    if (String(input).includes('/get-session')) {
      return Response.json({
        session: { token: 123, expiresAt: new Date(NOW + 7 * 24 * 3600_000).toISOString(), userId: 'u1' },
        user: { id: 'u1', email: 'proof@example.test' },
      });
    }
    return numeric.fetchFn(input, init);
  }) as typeof fetch;
  const m3 = memIo();
  await assert.rejects(
    runPhase('baseline-prisma', baseEnv('prisma', -60_000), numericFetch, m3.io, { nowMs: NOW }),
    /field types malformed/,
  );
  assert.equal(m3.get(), null);
});

test('47F clearing duplicates, value shape, __Secure- prefix pinned', async () => {
  const good =
    '__Secure-better-auth.session_token=token-1.sig; Max-Age=604800; Path=/; HttpOnly; Secure; SameSite=Lax';
  const cases: [string | string[], RegExp][] = [
    // Live-then-clearing: a browser honours the clearing entry;
    // the empty cookie used to be skipped before the duplicate
    // check and the harness replayed the live copy.
    [[good, '__Secure-better-auth.session_token=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax'], /empty\/clearing/],
    [[good, '__Secure-better-auth.session_data=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax'], /empty\/clearing/],
    // Value shapes a browser jar parses differently than the
    // replay header (space / quoted / comma-folded).
    ['__Secure-better-auth.session_token=token 1.sig; Max-Age=604800; Path=/; HttpOnly; Secure; SameSite=Lax', /not the BA signed\/cache shape/],
    ['__Secure-better-auth.session_token="token-1.sig"; Max-Age=604800; Path=/; HttpOnly; Secure; SameSite=Lax', /not the BA signed\/cache shape/],
    ['__Secure-better-auth.session_token=token-1.sig,other=1; Max-Age=604800; Path=/; HttpOnly; Secure; SameSite=Lax', /not the BA signed\/cache shape/],
    // useSecureCookies=true: unprefixed https mint is not the
    // configured BA cookie; mixed prefix likewise.
    ['better-auth.session_token=token-1.sig; Max-Age=604800; Path=/; HttpOnly; Secure; SameSite=Lax', /missing __Secure- prefix on https/],
    [[good, 'better-auth.session_data=cache; Max-Age=300; Path=/; HttpOnly; Secure; SameSite=Lax'], /missing __Secure- prefix on https/],
  ];
  for (const [mintAttrs, want] of cases) {
    const bad = mockFetch({ mintAttrs });
    const m = memIo();
    await assert.rejects(
      runPhase('baseline-prisma', baseEnv('prisma', -60_000), bad.fetchFn, m.io, { nowMs: NOW }),
      want,
    );
    assert.equal(m.get(), null);
    assert.equal(bad.sessions.size, 0, 'bad-shape mint revoked');
  }
});

test('47F counted responses: health JSON, get-session clearing, sign-out success', async () => {
  // Proxy text /health embedding the ok JSON: not the auth service.
  const h = mockFetch();
  const hSeen: string[] = [];
  const textHealth = (async (input: string, init?: RequestInit) => {
    hSeen.push(new URL(String(input)).pathname);
    if (String(input).includes('/health')) {
      return new Response('{"status":"ok","db":"ok"}', {
        status: 200,
        headers: { 'content-type': 'text/plain' },
      });
    }
    return h.fetchFn(input, init);
  }) as typeof fetch;
  const mh = memIo();
  await assert.rejects(
    runPhase('baseline-prisma', baseEnv('prisma', -60_000), textHealth, mh.io, { nowMs: NOW }),
    /\/health 200 with non-JSON/,
  );
  assert.deepEqual(hSeen, ['/health'], 'no sign-in behind a fake health');

  // get-session resolves in body while clearing the cookie:
  // cleanup must keep state, session not declared handled.
  const { fetchFn, sessions } = mockFetch();
  const m = memIo();
  await runPhase('baseline-prisma', baseEnv('prisma', -60_000), fetchFn, m.io, { nowMs: NOW });
  const clearing = (async (input: string, init?: RequestInit) => {
    const res = await fetchFn(input, init);
    if (String(input).includes('/get-session') && res.status === 200) {
      const headers = new Headers(res.headers);
      headers.append(
        'set-cookie',
        '__Secure-better-auth.session_token=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax',
      );
      return new Response(await res.text(), { status: 200, headers });
    }
    return res;
  }) as typeof fetch;
  await assert.rejects(
    runPhase('cleanup', baseEnv('prisma'), clearing, m.io, { nowMs: NOW }),
    /resolved while clearing the session cookie; state kept/,
  );
  assert.ok(m.get(), 'state kept');
  assert.equal(sessions.size, 1, 'session still live server-side');

  // Sign-out 200 HTML / success=false never reached BA: state
  // kept, retry with the real endpoint completes cleanup.
  for (const fake of [
    () => new Response('<html>ok</html>', { status: 200 }),
    () => Response.json({ success: false }, { status: 200 }),
  ]) {
    const wrapped = (async (input: string, init?: RequestInit) => {
      if (String(input).includes('/sign-out')) return fake();
      return fetchFn(input, init);
    }) as typeof fetch;
    await assert.rejects(
      runPhase('cleanup', baseEnv('prisma'), wrapped, m.io, { nowMs: NOW }),
      /sign-out status 200.*expected 200 JSON success=true; state kept/,
    );
    assert.ok(m.get(), 'state kept after fake sign-out');
  }
  const out = await runPhase('cleanup', baseEnv('prisma'), fetchFn, m.io, { nowMs: NOW });
  assert.match(out, /PASS cleanup.*revocation verified/);
  assert.equal(sessions.size, 0);
});

test('47F state exact attrs/windows, evidence shape, prd<N>/offset bounds', async () => {
  const { fetchFn } = mockFetch();
  const m = memIo();
  await runPhase('baseline-prisma', baseEnv('prisma', -120_000), fetchFn, m.io, { nowMs: NOW });
  const st = m.get()!;
  // cookieAttrs must be the exact configured set: loose shapes
  // used to fail only after verify-drizzle revoked the baseline.
  for (const cookieAttrs of [
    '__Secure-better-auth.session_token[httponly]',
    '__Secure-better-auth.session_token[secure;httponly;path=/;samesite=lax]',
    '__Secure-better-auth.session_token[httponly;path=/;samesite=lax;secure;evil=1]',
  ]) {
    assert.throws(() => parseState({ ...st, cookieAttrs }), /cookieAttrs malformed/);
  }
  assert.throws(() => parseState({ ...st, phase: 'cleanup' }), /phase invalid/);
  assert.throws(
    () => parseState({ ...st, bootTs: new Date(NOW + 3600_000).toISOString() }),
    /bootTs after mintedAt/,
  );
  assert.throws(
    () => parseState({ ...st, expiresAt: new Date(NOW + 30 * 24 * 3600_000).toISOString() }),
    /not the 7d session window/,
  );
  // Mixed prefix + space value in the saved cookie.
  assert.throws(
    () => parseState({
      ...st,
      cookie: `${st.cookie}; better-auth.session_data=cache`,
      cookieAttrs: `${st.cookieAttrs} better-auth.session_data[httponly;path=/;samesite=lax;secure]`,
    }),
    /exactly one session_token/,
  );
  assert.throws(
    () => parseState({ ...st, cookie: st.cookie.replace('token-1', 'token 1') }),
    /exactly one session_token/,
  );
  // prd<N> prod-shaped; impossible UTC offsets are not logger ts.
  assert.throws(
    () => validateEnv(
      { ...baseEnv('prisma'), AUTH_STAGING_BASE_URL: 'https://auth-prd2.example.test', AUTH_STAGING_ALLOWED_HOST: 'auth-prd2.example.test' },
      'baseline-prisma', NOW),
    /looks like production/,
  );
  const line = JSON.parse(baseEnv('prisma').AUTH_STAGING_ADAPTER_LOG_LINE);
  assert.throws(
    () => validateEnv(
      { ...baseEnv('prisma'), AUTH_STAGING_ADAPTER_LOG_LINE: JSON.stringify({ ...line, ts: '2026-12-17T14:59:00+14:59' }) },
      'baseline-prisma', NOW),
    /ts missing\/unparseable/,
  );
  // A real offset form still attests (Dhaka +06:00 = boot -60s).
  validateEnv(
    { ...baseEnv('prisma'), AUTH_STAGING_ADAPTER_LOG_LINE: JSON.stringify({ ...line, ts: '2026-12-18T05:59:00+06:00' }) },
    'baseline-prisma', NOW);
  // Evidence must be newline-terminated JSONL before any mint;
  // directory paths refused with a clear message.
  const dir = mkdtempSync(join(tmpdir(), 'p47f-evidence-'));
  chmodSync(dir, 0o700);
  const evPath = join(dir, 'evidence.jsonl');
  writeFileSync(evPath, '{"result":"PASS"}', { mode: 0o600 });
  assert.throws(() => checkEvidencePath(evPath), /does not end with a newline/);
  writeFileSync(evPath, 'not json\n', { mode: 0o600 });
  assert.throws(() => checkEvidencePath(evPath), /non-JSON line/);
  // 59 F: the positive line is a full harness record now —
  // '{"result":"PASS"}' alone is refused (see 59F test).
  writeFileSync(
    evPath,
    `${JSON.stringify({ ts: bootAt(0), phase: 'preflight', host: 'auth-staging.example.test', adapterAttested: 'prisma', bootTs: bootAt(-60_000), tokenSha256: null, expiresAt: null, result: 'PASS' })}\n`,
    { mode: 0o600 },
  );
  checkEvidencePath(evPath);
  const sub = join(dir, 'subdir');
  mkdirSync(sub);
  assert.throws(() => checkEvidencePath(sub), /not a regular file/);
  assert.throws(() => checkStatePath(sub), /not a regular file/);
});

test('48F get-session/sign-out session-cookie divergence refused', async () => {
  // BA get-session legitimately re-sets session_data (cache
  // refresh, Max-Age=300) and, on sliding refresh, session_token
  // with the SAME value (Max-Age=604800). 47 F refused only a
  // CLEARING entry: a rotated token value, a short-lived or
  // Path-scoped re-set, a live dont_remember, or a chunked
  // session_data all passed while a real browser jar diverged
  // from the cookie the harness replays. Bare-null / sign-out
  // carrying a LIVE session cookie likewise faked dead/revoked
  // while the browser held an untracked live session.
  const tokenAttrs = 'Max-Age=604800; Path=/; HttpOnly; Secure; SameSite=Lax';
  const dataAttrs = 'Max-Age=300; Path=/; HttpOnly; Secure; SameSite=Lax';
  const diverging: [string, RegExp][] = [
    [`__Secure-better-auth.session_token=token-9.sig; ${tokenAttrs}`, /different session_token/],
    ['__Secure-better-auth.session_token=token-1.sig; Max-Age=60; Path=/; HttpOnly; Secure; SameSite=Lax', /Max-Age=60 is not the configured/],
    ['__Secure-better-auth.session_token=token-1.sig; Max-Age=604800; Path=/api; HttpOnly; Secure; SameSite=Lax', /Path is not \//],
    ['__Secure-better-auth.dont_remember=true; Path=/; HttpOnly; Secure; SameSite=Lax', /dont_remember/],
    [`__Secure-better-auth.session_data.0=chunk; ${dataAttrs}`, /chunked/],
    [`__Secure-better-auth.session_data=cache2; Max-Age=604800; Path=/; HttpOnly; Secure; SameSite=Lax`, /session_data cookie Max-Age=604800 is not the configured 300s/],
  ];
  for (const [setCookie, want] of diverging) {
    const { fetchFn, sessions } = mockFetch();
    const m = memIo();
    await runPhase('baseline-prisma', baseEnv('prisma', -60_000), fetchFn, m.io, { nowMs: NOW });
    const wrapped = (async (input: string, init?: RequestInit) => {
      const res = await fetchFn(input, init);
      if (String(input).includes('/get-session') && res.status === 200) {
        const headers = new Headers(res.headers);
        headers.append('set-cookie', setCookie);
        return new Response(await res.text(), { status: 200, headers });
      }
      return res;
    }) as typeof fetch;
    await assert.rejects(
      runPhase('cleanup', baseEnv('prisma'), wrapped, m.io, { nowMs: NOW }),
      want,
    );
    assert.ok(m.get(), 'state kept on diverging get-session cookie');
    assert.equal(sessions.size, 1, 'session not falsely handled');
  }
  // Duplicate session_data refresh entries: browser last-wins,
  // replay ambiguous.
  {
    const { fetchFn } = mockFetch();
    const m = memIo();
    await runPhase('baseline-prisma', baseEnv('prisma', -60_000), fetchFn, m.io, { nowMs: NOW });
    const wrapped = (async (input: string, init?: RequestInit) => {
      const res = await fetchFn(input, init);
      if (String(input).includes('/get-session') && res.status === 200) {
        const headers = new Headers(res.headers);
        headers.append('set-cookie', `__Secure-better-auth.session_data=cacheA; ${dataAttrs}`);
        headers.append('set-cookie', `__Secure-better-auth.session_data=cacheB; ${dataAttrs}`);
        return new Response(await res.text(), { status: 200, headers });
      }
      return res;
    }) as typeof fetch;
    await assert.rejects(
      runPhase('cleanup', baseEnv('prisma'), wrapped, m.io, { nowMs: NOW }),
      /duplicate session cookies/,
    );
    assert.ok(m.get(), 'state kept on duplicate refresh cookies');
  }
  // Bare-null while setting a LIVE session cookie is not
  // already-dead: state must not be deleted.
  {
    const { fetchFn, sessions } = mockFetch();
    const m = memIo();
    await runPhase('baseline-prisma', baseEnv('prisma', -60_000), fetchFn, m.io, { nowMs: NOW });
    sessions.clear();
    const wrapped = (async (input: string, init?: RequestInit) => {
      if (String(input).includes('/get-session')) {
        const headers = new Headers({ 'content-type': 'application/json' });
        headers.append(
          'set-cookie',
          `__Secure-better-auth.session_token=token-9.sig; ${tokenAttrs}`,
        );
        return new Response('null', { status: 200, headers });
      }
      return fetchFn(input, init);
    }) as typeof fetch;
    await assert.rejects(
      runPhase('cleanup', baseEnv('prisma'), wrapped, m.io, { nowMs: NOW }),
      /unresolved while setting a live session cookie; state kept/,
    );
    assert.ok(m.get(), 'state kept: bare-null + live set is not dead');
  }
  // Sign-out success while setting a LIVE (rotated) session
  // cookie: old session revokes, browser holds an untracked new
  // one — cleanup must keep state, not print PASS.
  {
    const { fetchFn, sessions } = mockFetch();
    const m = memIo();
    await runPhase('baseline-prisma', baseEnv('prisma', -60_000), fetchFn, m.io, { nowMs: NOW });
    const wrapped = (async (input: string, init?: RequestInit) => {
      const res = await fetchFn(input, init);
      if (String(input).includes('/sign-out')) {
        const headers = new Headers(res.headers);
        headers.append(
          'set-cookie',
          `__Secure-better-auth.session_token=token-9.sig; ${tokenAttrs}`,
        );
        return new Response(await res.text(), { status: 200, headers });
      }
      return res;
    }) as typeof fetch;
    await assert.rejects(
      runPhase('cleanup', baseEnv('prisma'), wrapped, m.io, { nowMs: NOW }),
      /sign-out set a live session cookie; state kept/,
    );
    assert.ok(m.get(), 'state kept after live-setting sign-out');
    assert.equal(sessions.size, 0, 'old session did revoke server-side');
  }
  // Positive control: BA's real refresh shape — same token pair
  // re-set + fresh session_data cache — still passes cleanup.
  {
    const { fetchFn, sessions } = mockFetch();
    const m = memIo();
    await runPhase('baseline-prisma', baseEnv('prisma', -60_000), fetchFn, m.io, { nowMs: NOW });
    const wrapped = (async (input: string, init?: RequestInit) => {
      const res = await fetchFn(input, init);
      if (String(input).includes('/get-session') && res.status === 200 && (await res.clone().text()) !== 'null') {
        const headers = new Headers(res.headers);
        headers.append(
          'set-cookie',
          `__Secure-better-auth.session_token=token-1.sig; ${tokenAttrs}`,
        );
        headers.append(
          'set-cookie',
          `__Secure-better-auth.session_data=cacheFresh; ${dataAttrs}`,
        );
        return new Response(await res.text(), { status: 200, headers });
      }
      return res;
    }) as typeof fetch;
    const out = await runPhase('cleanup', baseEnv('prisma'), wrapped, m.io, { nowMs: NOW });
    assert.match(out, /PASS cleanup.*revocation verified/);
    assert.equal(sessions.size, 0);
  }
});

test('49F non-canonical session-cookie names (WSP/bare) refused', async () => {
  // RFC 6265bis: a browser trims WSP around the cookie name and
  // treats a bare name (no '=') as that name with an empty
  // value, so `session_token =rotated` overwrites the jar entry
  // and bare `session_token; Max-Age=0` clears it. 48 F's parser
  // silently dropped both forms (eq<=0 / exact-name regex on
  // the untrimmed name): get-session could resolve in the body
  // while the browser jar rotated/cleared, bare-null/sign-out
  // could set a live token, and a whitespace-name mint was
  // neither kept nor self-revoked. BA only ever emits canonical
  // `name=value` (expireCookie `name=; Max-Age=0`).
  const tokenAttrs = 'Max-Age=604800; Path=/; HttpOnly; Secure; SameSite=Lax';
  const diverging = [
    `__Secure-better-auth.session_token =rotated.sig; ${tokenAttrs}`,
    `__Secure-better-auth.session_token\t=rotated.sig; ${tokenAttrs}`,
    '__Secure-better-auth.session_token; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax',
    '__Secure-better-auth.dont_remember =true; Path=/; HttpOnly; Secure; SameSite=Lax',
    '__Secure-better-auth.session_data.0; Max-Age=300; Path=/; HttpOnly; Secure; SameSite=Lax',
    `__Secure-better-auth.session_data =cache2; Max-Age=300; Path=/; HttpOnly; Secure; SameSite=Lax`,
  ];
  for (const setCookie of diverging) {
    const { fetchFn, sessions } = mockFetch();
    const m = memIo();
    await runPhase('baseline-prisma', baseEnv('prisma', -60_000), fetchFn, m.io, { nowMs: NOW });
    const wrapped = (async (input: string, init?: RequestInit) => {
      const res = await fetchFn(input, init);
      if (String(input).includes('/get-session') && res.status === 200) {
        const headers = new Headers(res.headers);
        headers.append('set-cookie', setCookie);
        return new Response(await res.text(), { status: 200, headers });
      }
      return res;
    }) as typeof fetch;
    await assert.rejects(
      runPhase('cleanup', baseEnv('prisma'), wrapped, m.io, { nowMs: NOW }),
      /non-canonical .* cookie \(whitespace\/bare name a browser still honours\); refusing proof/,
    );
    assert.ok(m.get(), 'state kept on non-canonical get-session cookie');
    assert.equal(sessions.size, 1, 'session not falsely handled');
  }
  // Bare-null while setting a live whitespace-name token is not
  // already-dead; sign-out success setting one is not revoked.
  for (const where of ['get-session', 'sign-out'] as const) {
    const { fetchFn, sessions } = mockFetch();
    const m = memIo();
    await runPhase('baseline-prisma', baseEnv('prisma', -60_000), fetchFn, m.io, { nowMs: NOW });
    if (where === 'get-session') sessions.clear();
    const wrapped = (async (input: string, init?: RequestInit) => {
      const res = await fetchFn(input, init);
      if (String(input).includes(`/${where}`)) {
        const headers = new Headers(res.headers);
        headers.append(
          'set-cookie',
          `__Secure-better-auth.session_token =rotated.sig; ${tokenAttrs}`,
        );
        return new Response(await res.text(), { status: 200, headers });
      }
      return res;
    }) as typeof fetch;
    await assert.rejects(
      runPhase('cleanup', baseEnv('prisma'), wrapped, m.io, { nowMs: NOW }),
      /non-canonical .* refusing proof/,
    );
    assert.ok(m.get(), `state kept: ${where} live whitespace-name set is not dead/revoked`);
  }
  // Mint side: whitespace-name token alone, canonical + rotated
  // whitespace-name second token, and a non-200 sign-in carrying
  // only a whitespace-name token all refuse AND self-revoke
  // (revocableCookies canonicalizes the pair a browser sends).
  const mintCases: [Parameters<typeof mockFetch>[0], RegExp][] = [
    [
      { mintAttrs: `__Secure-better-auth.session_token =token-1.sig; ${tokenAttrs}` },
      /non-canonical .* refusing proof; minted session revoked/,
    ],
    [
      {
        mintAttrs: [
          `__Secure-better-auth.session_token=token-1.sig; ${tokenAttrs}`,
          `__Secure-better-auth.session_token =rotated.sig; ${tokenAttrs}`,
        ],
      },
      /non-canonical .* refusing proof; minted session revoked/,
    ],
    [
      {
        signInStatus: 500,
        mintAttrs: `__Secure-better-auth.session_token =token-1.sig; ${tokenAttrs}`,
      },
      /carried a session cookie; minted session revoked/,
    ],
  ];
  for (const [opts, want] of mintCases) {
    const bad = mockFetch(opts);
    const m = memIo();
    await assert.rejects(
      runPhase('baseline-prisma', baseEnv('prisma', -60_000), bad.fetchFn, m.io, { nowMs: NOW }),
      want,
    );
    assert.equal(m.get(), null);
    assert.equal(bad.sessions.size, 0, 'whitespace-name mint not orphaned');
  }
  // Positive controls: BA's canonical clearing shape on
  // bare-null still counts as already-dead, and non-session
  // cookies in whitespace/bare form are still ignored.
  {
    const { fetchFn, sessions } = mockFetch();
    const m = memIo();
    await runPhase('baseline-prisma', baseEnv('prisma', -60_000), fetchFn, m.io, { nowMs: NOW });
    sessions.clear();
    const wrapped = (async (input: string, init?: RequestInit) => {
      const res = await fetchFn(input, init);
      if (String(input).includes('/get-session')) {
        const headers = new Headers(res.headers);
        headers.append(
          'set-cookie',
          '__Secure-better-auth.session_token=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax',
        );
        headers.append('set-cookie', 'other_app =x; Path=/');
        headers.append('set-cookie', 'bare_other; Path=/');
        return new Response(await res.text(), { status: 200, headers });
      }
      return res;
    }) as typeof fetch;
    const out = await runPhase('cleanup', baseEnv('prisma'), wrapped, m.io, { nowMs: NOW });
    assert.match(out, /PASS cleanup.*already unresolved/);
    assert.equal(m.get(), null);
  }
});

test('50F folded/comma-joined Set-Cookie session segment refused', async () => {
  // A proxy/header folder can join several Set-Cookie values into
  // ONE header line. Node's getSetCookie() does not split a folded
  // line back apart, and the parser classified only the first
  // cookie: `foo=bar; Path=/, __Secure-...session_token=rotated`
  // was ignored as a non-session cookie while agents that split
  // folded headers stored the rotated token (the 48/49 F jar
  // divergence in folded form). A folded mint was worse: sign-in
  // validation refused (0 kept tokens) but revocableCookies also
  // missed the folded pair, so the live mint orphaned with no
  // self-revoke. BA emits one Set-Cookie header per cookie, never
  // a folded line; a session-like segment after a comma refuses.
  const tokenAttrs = 'Max-Age=604800; Path=/; HttpOnly; Secure; SameSite=Lax';
  const foldedLive =
    `foo=bar; Path=/, __Secure-better-auth.session_token=rotated.sig; ${tokenAttrs}`;
  const diverging = [
    foldedLive,
    // dont_remember=false first: parser used to return early.
    `__Secure-better-auth.dont_remember=false; Path=/, __Secure-better-auth.session_token=rotated.sig; ${tokenAttrs}`,
    // Bare clearing segment second.
    'foo=bar; Path=/, __Secure-better-auth.session_token; Max-Age=0; Path=/',
    // Chunked cache + live dont_remember segments second.
    'foo=bar; Path=/, __Secure-better-auth.session_data.0=chunk; Max-Age=300; Path=/',
    'foo=bar; Path=/, __Secure-better-auth.dont_remember=true; Path=/',
    // Expires comma first, folded session segment after it.
    `foo=bar; Expires=Wed, 21 Oct 2026 07:28:00 GMT; Path=/, __Secure-better-auth.session_token=rotated.sig; ${tokenAttrs}`,
  ];
  for (const setCookie of diverging) {
    const { fetchFn, sessions } = mockFetch();
    const m = memIo();
    await runPhase('baseline-prisma', baseEnv('prisma', -60_000), fetchFn, m.io, { nowMs: NOW });
    const wrapped = (async (input: string, init?: RequestInit) => {
      const res = await fetchFn(input, init);
      if (String(input).includes('/get-session') && res.status === 200) {
        const headers = new Headers(res.headers);
        headers.append('set-cookie', setCookie);
        return new Response(await res.text(), { status: 200, headers });
      }
      return res;
    }) as typeof fetch;
    await assert.rejects(
      runPhase('cleanup', baseEnv('prisma'), wrapped, m.io, { nowMs: NOW }),
      /folded\/comma-joined .* refusing proof/,
    );
    assert.ok(m.get(), 'state kept on folded get-session cookie');
    assert.equal(sessions.size, 1, 'session not falsely handled');
  }
  // Bare-null / sign-out success carrying a folded live token is
  // not already-dead/revoked.
  for (const where of ['get-session', 'sign-out'] as const) {
    const { fetchFn, sessions } = mockFetch();
    const m = memIo();
    await runPhase('baseline-prisma', baseEnv('prisma', -60_000), fetchFn, m.io, { nowMs: NOW });
    if (where === 'get-session') sessions.clear();
    const wrapped = (async (input: string, init?: RequestInit) => {
      const res = await fetchFn(input, init);
      if (String(input).includes(`/${where}`)) {
        const headers = new Headers(res.headers);
        headers.append('set-cookie', foldedLive);
        return new Response(await res.text(), { status: 200, headers });
      }
      return res;
    }) as typeof fetch;
    await assert.rejects(
      runPhase('cleanup', baseEnv('prisma'), wrapped, m.io, { nowMs: NOW }),
      /folded\/comma-joined .* refusing proof/,
    );
    assert.ok(m.get(), `state kept: ${where} folded live set is not dead/revoked`);
  }
  // Mint side: folded token alone and on a non-200 sign-in both
  // refuse AND self-revoke (revocableCookies extracts the folded
  // pair). Folded value is token-1.sig, the mock's live session.
  const foldedMint =
    `foo=bar; Path=/, __Secure-better-auth.session_token=token-1.sig; ${tokenAttrs}`;
  const mintCases: [Parameters<typeof mockFetch>[0], RegExp][] = [
    [{ mintAttrs: foldedMint }, /folded\/comma-joined .* refusing proof; minted session revoked/],
    [
      { signInStatus: 500, mintAttrs: foldedMint },
      /carried a session cookie; minted session revoked/,
    ],
  ];
  for (const [opts, want] of mintCases) {
    const bad = mockFetch(opts);
    const m = memIo();
    await assert.rejects(
      runPhase('baseline-prisma', baseEnv('prisma', -60_000), bad.fetchFn, m.io, { nowMs: NOW }),
      want,
    );
    assert.equal(m.get(), null);
    assert.equal(bad.sessions.size, 0, 'folded mint not orphaned');
  }
  // Positive controls: a non-session cookie whose Expires value
  // contains a comma, and a folded pair of non-session cookies,
  // are still ignored; canonical clearing still counts as dead.
  {
    const { fetchFn, sessions } = mockFetch();
    const m = memIo();
    await runPhase('baseline-prisma', baseEnv('prisma', -60_000), fetchFn, m.io, { nowMs: NOW });
    sessions.clear();
    const wrapped = (async (input: string, init?: RequestInit) => {
      const res = await fetchFn(input, init);
      if (String(input).includes('/get-session')) {
        const headers = new Headers(res.headers);
        headers.append(
          'set-cookie',
          '__Secure-better-auth.session_token=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax',
        );
        headers.append(
          'set-cookie',
          'other_app=x; Expires=Wed, 21 Oct 2026 07:28:00 GMT; Path=/',
        );
        headers.append('set-cookie', 'foo=bar; Path=/, baz=qux; Path=/');
        return new Response(await res.text(), { status: 200, headers });
      }
      return res;
    }) as typeof fetch;
    const out = await runPhase('cleanup', baseEnv('prisma'), wrapped, m.io, { nowMs: NOW });
    assert.match(out, /PASS cleanup.*already unresolved/);
    assert.equal(m.get(), null);
  }
});

test('51F /health session-cookie divergence refused', async () => {
  // /health is the one counted response whose Set-Cookie the
  // harness never inspected (48 F counted get-session/sign-out,
  // 49/50 F hardened the parser those share). The real /health
  // (src/server.ts) sets no cookie at all, and health runs FIRST
  // in every phase: a live rotated token, a clearing cookie, a
  // chunked/live-dont_remember/whitespace/folded session segment
  // on /health was silently dropped while the replayed old
  // cookie kept passing — cleanup could PASS and delete state
  // with an untracked live session (or a browser-cleared one)
  // in the jar. Any session cookie on /health refuses proof.
  const tokenAttrs = 'Max-Age=604800; Path=/; HttpOnly; Secure; SameSite=Lax';
  const diverging = [
    `__Secure-better-auth.session_token=rotated.sig; ${tokenAttrs}`,
    '__Secure-better-auth.session_token=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax',
    '__Secure-better-auth.session_data=cachevalue; Max-Age=300; Path=/; HttpOnly; Secure; SameSite=Lax',
    '__Secure-better-auth.session_data.0=chunk; Max-Age=300; Path=/',
    '__Secure-better-auth.dont_remember=true; Path=/',
    `__Secure-better-auth.session_token =rotated.sig; ${tokenAttrs}`,
    `foo=bar; Path=/, __Secure-better-auth.session_token=rotated.sig; ${tokenAttrs}`,
  ];
  const withHealthCookie = (
    fetchFn: typeof fetch,
    setCookie: string | string[],
  ) =>
    (async (input: string, init?: RequestInit) => {
      const res = await fetchFn(input, init);
      if (String(input).includes('/health')) {
        const headers = new Headers(res.headers);
        for (const sc of Array.isArray(setCookie) ? setCookie : [setCookie]) {
          headers.append('set-cookie', sc);
        }
        return new Response(await res.text(), { status: res.status, headers });
      }
      return res;
    }) as typeof fetch;
  for (const setCookie of diverging) {
    const { fetchFn, sessions, seen } = mockFetch();
    const m = memIo();
    await runPhase('baseline-prisma', baseEnv('prisma', -60_000), fetchFn, m.io, { nowMs: NOW });
    const before = seen.length;
    await assert.rejects(
      runPhase('cleanup', baseEnv('prisma'), withHealthCookie(fetchFn, setCookie), m.io, { nowMs: NOW }),
      /\/health .*session cookie|folded\/comma-joined|non-canonical|chunked|dont_remember/,
    );
    assert.ok(m.get(), 'state kept on /health session cookie');
    assert.equal(sessions.size, 1, 'session not falsely handled');
    assert.deepEqual(seen.slice(before), ['/health'], 'no get-session/sign-out behind a diverging /health');
  }
  // Baseline/preflight too: no mint behind a diverging /health.
  {
    const bad = mockFetch();
    const m = memIo();
    await assert.rejects(
      runPhase(
        'baseline-prisma',
        baseEnv('prisma', -60_000),
        withHealthCookie(bad.fetchFn, diverging[0]),
        m.io,
        { nowMs: NOW },
      ),
      /\/health .*session cookie/,
    );
    assert.equal(m.get(), null);
    assert.deepEqual(bad.seen, ['/health'], 'no sign-in behind a diverging /health');
    assert.equal(bad.sessions.size, 0, 'nothing minted');
  }
  // Positive controls: non-session cookies (incl. an Expires
  // comma and a folded non-session pair) and an emptied
  // dont_remember on /health are still ignored.
  {
    const { fetchFn, sessions } = mockFetch();
    const m = memIo();
    await runPhase('baseline-prisma', baseEnv('prisma', -60_000), fetchFn, m.io, { nowMs: NOW });
    sessions.clear();
    const out = await runPhase(
      'cleanup',
      baseEnv('prisma'),
      withHealthCookie(fetchFn, [
        'other_app=x; Expires=Wed, 21 Oct 2026 07:28:00 GMT; Path=/',
        'foo=bar; Path=/, baz=qux; Path=/',
        '__Secure-better-auth.dont_remember=false; Path=/',
      ]),
      m.io,
      { nowMs: NOW },
    );
    assert.match(out, /PASS cleanup.*already unresolved/);
    assert.equal(m.get(), null);
  }
});

test('52F Clear-Site-Data cookies divergence refused', async () => {
  // Set-Cookie is not the only way a counted response moves the
  // browser jar: `Clear-Site-Data: "cookies"` (or "*") makes a
  // browser delete every cookie for the origin, while the
  // harness fetch ignores the header and replays the saved
  // cookie from state — the 47/48/51 F jar divergence with no
  // Set-Cookie at all. The real auth service never sends it
  // (no src/ emitter). Refused on /health (runs first), on
  // get-session (resolved = browser dropped what the body
  // proved; bare-null = the tamper control would clear the
  // REAL cookie origin-wide while the replay passes), and on
  // sign-in (order vs the mint's Set-Cookie is not pinned, so
  // the mint self-revokes like any other invalid mint).
  // Cache/storage-only values do not touch cookies and stay
  // ignored; sign-out is the one counted response whose whole
  // job is clearing, so Clear-Site-Data there is the clearing
  // shape 48 F already allows and revocation is still proven
  // by the bare-null read after it.
  const withClearSiteData = (
    fetchFn: typeof fetch,
    pathPart: string,
    value: string,
  ) =>
    (async (input: string, init?: RequestInit) => {
      const res = await fetchFn(input, init);
      if (String(input).includes(pathPart)) {
        const headers = new Headers(res.headers);
        headers.set('clear-site-data', value);
        return new Response(await res.text(), { status: res.status, headers });
      }
      return res;
    }) as typeof fetch;
  // /health: refused before anything else in the phase.
  for (const value of ['"cookies"', '"cache", "*"']) {
    const { fetchFn, sessions, seen } = mockFetch();
    const m = memIo();
    await runPhase('baseline-prisma', baseEnv('prisma', -60_000), fetchFn, m.io, { nowMs: NOW });
    const before = seen.length;
    await assert.rejects(
      runPhase('cleanup', baseEnv('prisma'), withClearSiteData(fetchFn, '/health', value), m.io, { nowMs: NOW }),
      /\/health sent Clear-Site-Data/,
    );
    assert.ok(m.get(), 'state kept on /health Clear-Site-Data');
    assert.equal(sessions.size, 1, 'session not falsely handled');
    assert.deepEqual(seen.slice(before), ['/health'], 'nothing behind a diverging /health');
  }
  // get-session resolved + Clear-Site-Data: body proves a
  // session the browser just dropped.
  {
    const { fetchFn, sessions } = mockFetch();
    const m = memIo();
    await runPhase('baseline-prisma', baseEnv('prisma', -60_000), fetchFn, m.io, { nowMs: NOW });
    await assert.rejects(
      runPhase('cleanup', baseEnv('prisma'), withClearSiteData(fetchFn, 'get-session', '"cookies"'), m.io, { nowMs: NOW }),
      /get-session sent Clear-Site-Data/,
    );
    assert.ok(m.get(), 'state kept on get-session Clear-Site-Data');
    assert.equal(sessions.size, 1, 'nothing signed out behind it');
  }
  // get-session bare-null + Clear-Site-Data: not already-dead
  // proof — state must not be deleted on it.
  {
    const { fetchFn, sessions } = mockFetch();
    const m = memIo();
    await runPhase('baseline-prisma', baseEnv('prisma', -60_000), fetchFn, m.io, { nowMs: NOW });
    sessions.clear();
    await assert.rejects(
      runPhase('cleanup', baseEnv('prisma'), withClearSiteData(fetchFn, 'get-session', '"cookies"'), m.io, { nowMs: NOW }),
      /get-session sent Clear-Site-Data/,
    );
    assert.ok(m.get(), 'state kept, not deleted as already-dead');
  }
  // Sign-in mint + Clear-Site-Data: refused, mint self-revoked.
  {
    const { fetchFn, sessions } = mockFetch();
    const m = memIo();
    await assert.rejects(
      runPhase('baseline-prisma', baseEnv('prisma', -60_000), withClearSiteData(fetchFn, 'sign-in/email', '"cookies"'), m.io, { nowMs: NOW }),
      /sign-in sent Clear-Site-Data.*minted session revoked/,
    );
    assert.equal(m.get(), null, 'no state written');
    assert.equal(sessions.size, 0, 'mint self-revoked, no live residue');
  }
  // Positive controls: cache/storage-only on /health ignored;
  // Clear-Site-Data on sign-out is clearing, revocation still
  // proven by bare-null.
  {
    const { fetchFn, sessions } = mockFetch();
    const m = memIo();
    await runPhase('baseline-prisma', baseEnv('prisma', -60_000), fetchFn, m.io, { nowMs: NOW });
    const wrapped = withClearSiteData(
      withClearSiteData(fetchFn, '/health', '"cache", "storage"'),
      'sign-out',
      '"cookies"',
    );
    const out = await runPhase('cleanup', baseEnv('prisma'), wrapped, m.io, { nowMs: NOW });
    assert.match(out, /PASS cleanup.*revocation verified/);
    assert.equal(m.get(), null);
    assert.equal(sessions.size, 0);
  }
});

test('53F JSON media-type + bare-null exactness refused', async () => {
  // 43/46 F pinned unresolved to 200 + bare JSON null + a JSON
  // content-type, but both checks were loose: the media-type
  // regex \bapplication/json\b also matches
  // application/json-patch+json and text/application/json, and
  // text.trim() strips NBSP/other Unicode whitespace JSON
  // itself forbids — so a proxy/WAF answering
  // application/json-patch+json, or application/json with an
  // NBSP-padded `null` no JSON parser accepts, faked
  // already-dead cleanup (state deleted, session still live),
  // health, a mint and sign-out success. BA/better-call and
  // src/server.ts only ever send exactly application/json
  // (parameters like charset allowed) and BA's session-less
  // body is exactly `null` (JSON whitespace allowed).
  const rewrite = (
    fetchFn: typeof fetch,
    pathPart: string,
    opts: { contentType?: string; body?: string },
  ) =>
    (async (input: string, init?: RequestInit) => {
      const res = await fetchFn(input, init);
      if (String(input).includes(pathPart)) {
        const headers = new Headers(res.headers);
        if (opts.contentType) headers.set('content-type', opts.contentType);
        return new Response(opts.body ?? (await res.text()), {
          status: res.status,
          headers,
        });
      }
      return res;
    }) as typeof fetch;
  // get-session fake-unresolved shapes while the session is
  // still live: cleanup must keep state, not delete it as
  // already-dead.
  for (const opts of [
    { body: '\u00A0null\u00A0' },
    { contentType: 'application/json-patch+json', body: 'null' },
    { contentType: 'text/application/json', body: 'null' },
  ]) {
    const { fetchFn, sessions } = mockFetch();
    const m = memIo();
    await runPhase('baseline-prisma', baseEnv('prisma', -60_000), fetchFn, m.io, { nowMs: NOW });
    await assert.rejects(
      runPhase('cleanup', baseEnv('prisma'), rewrite(fetchFn, 'get-session', opts), m.io, { nowMs: NOW }),
      /non-JSON content-type|only 200 bare-null counts as unresolved/,
    );
    assert.ok(m.get(), 'state kept on fake-unresolved get-session');
    assert.equal(sessions.size, 1, 'live session not falsely handled');
  }
  // /health with a JSON-ish media type is not the auth service.
  {
    const { fetchFn, sessions, seen } = mockFetch();
    const m = memIo();
    await runPhase('baseline-prisma', baseEnv('prisma', -60_000), fetchFn, m.io, { nowMs: NOW });
    const before = seen.length;
    await assert.rejects(
      runPhase(
        'cleanup',
        baseEnv('prisma'),
        rewrite(fetchFn, '/health', { contentType: 'application/json-patch+json' }),
        m.io,
        { nowMs: NOW },
      ),
      /\/health 200 with non-JSON content-type/,
    );
    assert.ok(m.get(), 'state kept on JSON-ish /health');
    assert.equal(sessions.size, 1);
    assert.deepEqual(seen.slice(before), ['/health'], 'nothing behind a fake /health');
  }
  // Sign-in mint under a JSON-ish media type: refused, mint
  // self-revoked like any non-JSON mint (46 F).
  {
    const { fetchFn, sessions } = mockFetch();
    const m = memIo();
    await assert.rejects(
      runPhase(
        'baseline-prisma',
        baseEnv('prisma', -60_000),
        rewrite(fetchFn, 'sign-in/email', { contentType: 'application/json-patch+json' }),
        m.io,
        { nowMs: NOW },
      ),
      /sign-in status 200 non-JSON.*minted session revoked/,
    );
    assert.equal(m.get(), null, 'no state written');
    assert.equal(sessions.size, 0, 'mint self-revoked, no live residue');
  }
  // Sign-out success under a JSON-ish media type: not BA
  // sign-out proof, state kept for retry.
  {
    const { fetchFn } = mockFetch();
    const m = memIo();
    await runPhase('baseline-prisma', baseEnv('prisma', -60_000), fetchFn, m.io, { nowMs: NOW });
    await assert.rejects(
      runPhase(
        'cleanup',
        baseEnv('prisma'),
        rewrite(fetchFn, 'sign-out', { contentType: 'application/json-patch+json' }),
        m.io,
        { nowMs: NOW },
      ),
      /sign-out status 200 non-JSON/,
    );
    assert.ok(m.get(), 'state kept on JSON-ish sign-out');
  }
  // Positive controls: charset parameter + case-variant media
  // type, and JSON-whitespace-padded bare null, still pass.
  {
    const { fetchFn, sessions } = mockFetch();
    const m = memIo();
    await runPhase('baseline-prisma', baseEnv('prisma', -60_000), fetchFn, m.io, { nowMs: NOW });
    sessions.clear();
    const wrapped = rewrite(
      rewrite(fetchFn, '/health', { contentType: 'Application/JSON; charset=utf-8' }),
      'get-session',
      { contentType: 'application/json; charset=utf-8', body: ' \t null\r\n' },
    );
    const out = await runPhase('cleanup', baseEnv('prisma'), wrapped, m.io, { nowMs: NOW });
    assert.match(out, /PASS cleanup.*already unresolved/);
    assert.equal(m.get(), null);
  }
});

test('54F sign-in body exactness: garbage/token-less/mixed mint refused', async () => {
  // 46/53 F pinned the mint's media type, and 45 F pinned the body
  // token WHEN PRESENT — but the body itself was never required to
  // be BA's session JSON. A 200 application/json sign-in carrying a
  // live mint cookie with an unparseable / null / token-less body
  // passed baseline on cookie + get-session alone, as did a body
  // naming a different user, redirect:true (harness sends no
  // callbackURL), or the two-factor intercept shape beside a live
  // cookie (real 2FA deletes the session). BA 1.7.30 sign-in/email
  // success is exactly {redirect:false, token, user:{id,email,...}}
  // (url dropped when no callbackURL).
  const rewriteBody = (fetchFn: typeof fetch, body: string) =>
    (async (input: string, init?: RequestInit) => {
      const res = await fetchFn(input, init);
      if (String(input).includes('/sign-in/email')) {
        return new Response(body, { status: res.status, headers: res.headers });
      }
      return res;
    }) as typeof fetch;
  const goodUser = { id: 'u1', email: 'proof@example.test' };
  for (const body of [
    'not-json',
    'null',
    '{}',
    '{"success":true}',
    JSON.stringify({ redirect: false, token: 'token-1', user: { id: 'u2', email: 'other@example.test' } }),
    JSON.stringify({ redirect: true, url: 'https://example.test/next', token: 'token-1', user: goodUser }),
    JSON.stringify({ twoFactorRedirect: true, twoFactorMethods: ['totp'], token: 'token-1', user: goodUser }),
  ]) {
    const { fetchFn, sessions } = mockFetch();
    const m = memIo();
    await assert.rejects(
      runPhase('baseline-prisma', baseEnv('prisma', -60_000), rewriteBody(fetchFn, body), m.io, { nowMs: NOW }),
      /sign-in body .*minted session revoked/,
    );
    assert.equal(m.get(), null, 'no state written');
    assert.equal(sessions.size, 0, 'mint self-revoked, no live residue');
  }
  // Positive control: exact BA shape (extra user fields from
  // parseUserOutput allowed) still passes baseline.
  const { fetchFn } = mockFetch();
  const m = memIo();
  const out = await runPhase(
    'baseline-prisma',
    baseEnv('prisma', -60_000),
    rewriteBody(fetchFn, JSON.stringify({
      redirect: false,
      token: 'token-1',
      user: { ...goodUser, name: 'Proof', emailVerified: true },
    })),
    m.io,
    { nowMs: NOW },
  );
  assert.match(out, /PASS baseline-prisma/);
});

test('55F counted-response body key exactness refused', async () => {
  // 54 F pinned the sign-in body's required fields, but no counted
  // response pinned its exact top-level key set: a proxy/wrong-app
  // body carrying the checked fields PLUS smuggled extras passed
  // every phase. Real shapes (BA 1.7.30 dist + src/server.ts;
  // undefined fields drop out of JSON.stringify, harness sends no
  // callbackURL and the proof account has no provider logout, and
  // auth-options sets no deferSessionRefresh): /health exactly
  // {status,db}, sign-in exactly {redirect,token,user} (url
  // dropped), get-session exactly {session,user} (no
  // needsRefresh; user object always present — a session.userId-
  // only body used to resolve via the fallback), sign-out exactly
  // {success} (url/redirect dropped). Inner session/user fields
  // stay open (parseSessionOutput/parseUserOutput + plugins).
  const rewrite = (fetchFn: typeof fetch, pathPart: string, body: string) =>
    (async (input: string, init?: RequestInit) => {
      const res = await fetchFn(input, init);
      if (String(input).includes(pathPart)) {
        return new Response(body, { status: res.status, headers: res.headers });
      }
      return res;
    }) as typeof fetch;
  const goodUser = { id: 'u1', email: 'proof@example.test' };
  const session = {
    token: 'token-1',
    expiresAt: new Date(NOW + 7 * 24 * 3600_000).toISOString(),
    userId: 'u1',
  };
  // /health with a smuggled adapter attestation: not the auth
  // service, nothing minted behind it.
  {
    const { fetchFn, seen } = mockFetch();
    const m = memIo();
    await assert.rejects(
      runPhase(
        'baseline-prisma',
        baseEnv('prisma', -60_000),
        rewrite(fetchFn, '/health', JSON.stringify({ status: 'ok', db: 'ok', adapter: 'drizzle' })),
        m.io,
        { nowMs: NOW },
      ),
      /\/health body is not exactly \{status,db\}/,
    );
    assert.deepEqual(seen, ['/health'], 'no sign-in behind a fake health');
    assert.equal(m.get(), null, 'no state written');
  }
  // Sign-in mint with url/session extras beside the exact fields:
  // refused, mint self-revoked (54 F path).
  for (const body of [
    JSON.stringify({ redirect: false, token: 'token-1', user: goodUser, url: 'https://example.test/next' }),
    JSON.stringify({ redirect: false, token: 'token-1', user: goodUser, session: { token: 'other' } }),
  ]) {
    const { fetchFn, sessions } = mockFetch();
    const m = memIo();
    await assert.rejects(
      runPhase('baseline-prisma', baseEnv('prisma', -60_000), rewrite(fetchFn, '/sign-in/email', body), m.io, { nowMs: NOW }),
      /sign-in body .*minted session revoked/,
    );
    assert.equal(m.get(), null, 'no state written');
    assert.equal(sessions.size, 0, 'mint self-revoked, no live residue');
  }
  // Get-session resolving with a needsRefresh extra, or with no
  // user object at all: cleanup keeps state, nothing signed out.
  for (const body of [
    JSON.stringify({ session, user: goodUser, needsRefresh: true }),
    JSON.stringify({ session }),
    JSON.stringify({ session, user: 'u1' }),
  ]) {
    const { fetchFn, sessions } = mockFetch();
    const m = memIo();
    await runPhase('baseline-prisma', baseEnv('prisma', -60_000), fetchFn, m.io, { nowMs: NOW });
    await assert.rejects(
      runPhase('cleanup', baseEnv('prisma'), rewrite(fetchFn, '/get-session', body), m.io, { nowMs: NOW }),
      /get-session body is not exactly \{session,user\}; state kept/,
    );
    assert.ok(m.get(), 'state kept on non-exact get-session body');
    assert.equal(sessions.size, 1, 'session not signed out behind a fake body');
  }
  // Sign-out provider-logout shape beside success:true: the proof
  // account has no provider and no callbackURL was sent, so this
  // is not BA sign-out proof; state kept for retry.
  {
    const { fetchFn } = mockFetch();
    const m = memIo();
    await runPhase('baseline-prisma', baseEnv('prisma', -60_000), fetchFn, m.io, { nowMs: NOW });
    await assert.rejects(
      runPhase(
        'cleanup',
        baseEnv('prisma'),
        rewrite(fetchFn, '/sign-out', JSON.stringify({ success: true, url: 'https://example.test/logout', redirect: true })),
        m.io,
        { nowMs: NOW },
      ),
      /sign-out body is not exactly \{success:true\}; state kept/,
    );
    assert.ok(m.get(), 'state kept on non-exact sign-out body');
  }
  // Positive control: exact top-level shapes (inner session/user
  // fields open) still pass baseline + cleanup.
  {
    const { fetchFn, sessions } = mockFetch();
    const m = memIo();
    const out = await runPhase('baseline-prisma', baseEnv('prisma', -60_000), fetchFn, m.io, { nowMs: NOW });
    assert.match(out, /PASS baseline-prisma/);
    const cleaned = await runPhase('cleanup', baseEnv('prisma'), fetchFn, m.io, { nowMs: NOW });
    assert.match(cleaned, /PASS cleanup.*revocation verified/);
    assert.equal(m.get(), null);
    assert.equal(sessions.size, 0);
  }
});

test('56F duplicate JSON keys in counted bodies refused', async () => {
  // 53-55 F pinned media type, bare-null, required fields and the
  // exact top-level key SET — but JSON.parse is last-wins, so a
  // body repeating a key collapses to the exact set before any
  // pin sees it: {"status":"degraded","status":"ok",...} passed
  // /health, a sign-in naming token-other then token-1 passed as
  // the mint, get-session/sign-out likewise. First-wins parsers
  // (some proxies/WAFs/log pipelines) read the OTHER value, so
  // the proof would attest a body no two readers agree on. Every
  // real emitter here is JSON.stringify (BA/better-call,
  // src/server.ts sendJson), which can never emit a duplicate
  // key — at any depth, including an escaped spelling of the
  // same key ("tok\u0065n"). Key-like text inside a string
  // VALUE is not a duplicate and must still pass.
  const rewrite = (fetchFn: typeof fetch, pathPart: string, body: string) =>
    (async (input: string, init?: RequestInit) => {
      const res = await fetchFn(input, init);
      if (String(input).includes(pathPart)) {
        return new Response(body, { status: res.status, headers: res.headers });
      }
      return res;
    }) as typeof fetch;
  // /health duplicate status: last-wins ok, first-wins degraded.
  {
    const { fetchFn, seen } = mockFetch();
    const m = memIo();
    await assert.rejects(
      runPhase(
        'baseline-prisma',
        baseEnv('prisma', -60_000),
        rewrite(fetchFn, '/health', '{"status":"degraded","status":"ok","db":"ok"}'),
        m.io,
        { nowMs: NOW },
      ),
      /\/health body carries duplicate JSON keys/,
    );
    assert.deepEqual(seen, ['/health'], 'no sign-in behind a duplicate-key health');
    assert.equal(m.get(), null, 'no state written');
  }
  // Sign-in mint with a duplicated token (plain, escaped-key and
  // inner user.id spellings): refused, mint self-revoked.
  for (const body of [
    '{"redirect":false,"token":"token-other","token":"token-1","user":{"id":"u1","email":"proof@example.test"}}',
    '{"redirect":false,"tok\\u0065n":"token-other","token":"token-1","user":{"id":"u1","email":"proof@example.test"}}',
    '{"redirect":false,"token":"token-1","user":{"id":"u2","id":"u1","email":"proof@example.test"}}',
  ]) {
    const { fetchFn, sessions } = mockFetch();
    const m = memIo();
    await assert.rejects(
      runPhase('baseline-prisma', baseEnv('prisma', -60_000), rewrite(fetchFn, '/sign-in/email', body), m.io, { nowMs: NOW }),
      /sign-in body carries duplicate JSON keys.*minted session revoked/,
    );
    assert.equal(m.get(), null, 'no state written');
    assert.equal(sessions.size, 0, 'mint self-revoked, no live residue');
  }
  // Get-session resolving with a duplicated inner session.token:
  // cleanup keeps state, nothing signed out behind it.
  {
    const { fetchFn, sessions } = mockFetch();
    const m = memIo();
    await runPhase('baseline-prisma', baseEnv('prisma', -60_000), fetchFn, m.io, { nowMs: NOW });
    const expiresAt = new Date(NOW + 7 * 24 * 3600_000).toISOString();
    await assert.rejects(
      runPhase(
        'cleanup',
        baseEnv('prisma'),
        rewrite(
          fetchFn,
          '/get-session',
          `{"session":{"token":"token-other","token":"token-1","expiresAt":"${expiresAt}","userId":"u1"},"user":{"id":"u1","email":"proof@example.test"}}`,
        ),
        m.io,
        { nowMs: NOW },
      ),
      /get-session body carries duplicate JSON keys; state kept/,
    );
    assert.ok(m.get(), 'state kept on duplicate-key get-session');
    assert.equal(sessions.size, 1, 'session not signed out behind a duplicate-key body');
  }
  // Sign-out duplicate success: not BA sign-out proof, state kept.
  {
    const { fetchFn } = mockFetch();
    const m = memIo();
    await runPhase('baseline-prisma', baseEnv('prisma', -60_000), fetchFn, m.io, { nowMs: NOW });
    await assert.rejects(
      runPhase(
        'cleanup',
        baseEnv('prisma'),
        rewrite(fetchFn, '/sign-out', '{"success":false,"success":true}'),
        m.io,
        { nowMs: NOW },
      ),
      /sign-out body carries duplicate JSON keys; state kept/,
    );
    assert.ok(m.get(), 'state kept on duplicate-key sign-out');
  }
  // Positive control: key-like text and braces inside string
  // values are not duplicate keys; exact shapes still pass.
  {
    const { fetchFn, sessions } = mockFetch();
    const m = memIo();
    const out = await runPhase(
      'baseline-prisma',
      baseEnv('prisma', -60_000),
      rewrite(
        fetchFn,
        '/sign-in/email',
        JSON.stringify({
          redirect: false,
          token: 'token-1',
          user: {
            id: 'u1',
            email: 'proof@example.test',
            name: '{"token":"a","token":"b"} \\"session\\":{}}',
          },
        }),
      ),
      m.io,
      { nowMs: NOW },
    );
    assert.match(out, /PASS baseline-prisma/);
    const cleaned = await runPhase('cleanup', baseEnv('prisma'), fetchFn, m.io, { nowMs: NOW });
    assert.match(cleaned, /PASS cleanup.*revocation verified/);
    assert.equal(m.get(), null);
    assert.equal(sessions.size, 0);
  }
});

test('57F duplicate JSON keys in boot line/state/evidence refused', async () => {
  // 56 F closed duplicate keys in counted response bodies, but
  // the operator-side JSON the proof rests on was still parsed
  // last-wins: a boot line naming adapter drizzle then prisma
  // attested prisma to the harness while a first-wins log
  // pipeline reads drizzle (likewise a closures auth.adapter
  // true-then-false, or an escaped "adapt\u0065r" spelling);
  // a state file repeating phase/cookie collapsed to the exact
  // 44 F key set with the passing value; an evidence line
  // repeating result FAIL-then-PASS filed as PASS. The real
  // emitters (src/logger.ts, writeStateFile, appendEvidenceFile)
  // are all JSON.stringify and never repeat a key. Key-like
  // text inside a string value is not a duplicate.
  const line = logLine('prisma', -60_000);
  for (const dup of [
    line.replace('"adapter":"prisma"', '"adapter":"drizzle","adapter":"prisma"'),
    line.replace('"adapt', '"adapt\\u0065r":"drizzle","adapt'),
    line.replace(
      '"auth.adapter":false',
      '"auth.adapter":true,"auth.adapter":false',
    ),
  ]) {
    assert.throws(
      () =>
        validateEnv(
          { ...baseEnv('prisma'), AUTH_STAGING_ADAPTER_LOG_LINE: dup },
          'baseline-prisma',
          NOW,
        ),
      /boot log line carries duplicate JSON keys/,
    );
  }
  // Positive control: the untouched logger line still attests.
  assert.equal(
    validateEnv(baseEnv('prisma'), 'baseline-prisma', NOW).host,
    'auth-staging.example.test',
  );
  // State file: duplicate phase/cookie refused at read, before
  // any phase can act on the last-wins value.
  const { fetchFn } = mockFetch();
  const m = memIo();
  await runPhase('baseline-prisma', baseEnv('prisma', -60_000), fetchFn, m.io, { nowMs: NOW });
  const dir = mkdtempSync(join(tmpdir(), 'p57f-dup-'));
  chmodSync(dir, 0o700);
  const statePath = join(dir, 'state.json');
  writeStateFile(statePath, m.get()!);
  assert.equal(readStateFile(statePath).phase, 'baseline-prisma');
  const stateText = readFileSync(statePath, 'utf8');
  for (const dup of [
    stateText.replace(
      '"phase":"baseline-prisma"',
      '"phase":"cleanup","phase":"baseline-prisma"',
    ),
    stateText.replace(
      '"cookie":"',
      '"cookie":"__Secure-better-auth.session_token=other.sig","cookie":"',
    ),
  ]) {
    writeFileSync(statePath, dup);
    chmodSync(statePath, 0o600);
    assert.throws(
      () => readStateFile(statePath),
      /state file carries duplicate JSON keys/,
    );
  }
  // Evidence JSONL: a prior line repeating result is not
  // harness evidence (59 F: the positive line is a real
  // preflight record; key-like text in a string value stays
  // covered by the 56F counted-body control).
  const evPath = join(dir, 'evidence.jsonl');
  writeFileSync(
    evPath,
    `${JSON.stringify({ ts: bootAt(0), phase: 'preflight', host: 'auth-staging.example.test', adapterAttested: 'prisma', bootTs: bootAt(-60_000), tokenSha256: null, expiresAt: null, result: 'PASS' })}\n`,
    { mode: 0o600 },
  );
  checkEvidencePath(evPath);
  writeFileSync(
    evPath,
    '{"ts":"2026-12-18T00:00:00.000Z","phase":"preflight","host":"h","adapterAttested":"prisma","bootTs":"2026-12-17T23:59:00.000Z","tokenSha256":null,"expiresAt":null,"result":"FAIL","result":"PASS"}\n',
  );
  chmodSync(evPath, 0o600);
  assert.throws(
    () => checkEvidencePath(evPath),
    /evidence file contains a line with duplicate JSON keys/,
  );
});

test('58F non-canonical JSON string escapes refused', async () => {
  // 56/57 F closed duplicate keys, escaped spellings included,
  // but a NON-duplicate escaped spelling still passed every pin:
  // "adapter":"pris\u006da" attested prisma, /health
  // "status":"o\u006b" passed, a sign-in "token":"token-\u0031"
  // minted, state "phase":"baseline-\u0070risma" and evidence
  // "result":"P\u0041SS" filed — while raw-text readers (log
  // grep, WAF/proxy rules, an operator eyeballing the line)
  // see a different string than the proof attests. Every real
  // emitter is JSON.stringify, whose escape set is exact:
  // \" \\ \b \f \n \r \t, \u00XX (lowercase) for the other
  // control chars, and \udXXX only for a LONE surrogate. It
  // never emits \/, \u0061-style escapes of printable chars,
  // uppercase hex, or an escaped surrogate PAIR (the raw char
  // is emitted). Canonical escapes in a string value (a user
  // name with a quote/newline/control/lone surrogate) and raw
  // non-ASCII still pass.
  const rewrite = (fetchFn: typeof fetch, pathPart: string, body: string) =>
    (async (input: string, init?: RequestInit) => {
      const res = await fetchFn(input, init);
      if (String(input).includes(pathPart)) {
        return new Response(body, { status: res.status, headers: res.headers });
      }
      return res;
    }) as typeof fetch;
  // Boot line: escaped adapter value / escaped closures key.
  const line = logLine('prisma', -60_000);
  for (const esc of [
    line.replace('"adapter":"prisma"', '"adapter":"pris\\u006da"'),
    line.replace('"auth.adapter":false', '"auth.\\u0061dapter":false'),
  ]) {
    assert.throws(
      () =>
        validateEnv(
          { ...baseEnv('prisma'), AUTH_STAGING_ADAPTER_LOG_LINE: esc },
          'baseline-prisma',
          NOW,
        ),
      /boot log line carries non-canonical JSON string escapes/,
    );
  }
  // /health escaped status: refused before any sign-in.
  {
    const { fetchFn, seen } = mockFetch();
    const m = memIo();
    await assert.rejects(
      runPhase(
        'baseline-prisma',
        baseEnv('prisma', -60_000),
        rewrite(fetchFn, '/health', '{"status":"o\\u006b","db":"ok"}'),
        m.io,
        { nowMs: NOW },
      ),
      /\/health body carries non-canonical JSON string escapes/,
    );
    assert.deepEqual(seen, ['/health'], 'no sign-in behind an escaped-spelling health');
    assert.equal(m.get(), null, 'no state written');
  }
  // Sign-in mint with escaped token / \/ in a user field:
  // refused, mint self-revoked.
  for (const body of [
    '{"redirect":false,"token":"token-\\u0031","user":{"id":"u1","email":"proof@example.test"}}',
    '{"redirect":false,"token":"token-1","user":{"id":"u1","email":"proof@example.test","name":"a\\/b"}}',
  ]) {
    const { fetchFn, sessions } = mockFetch();
    const m = memIo();
    await assert.rejects(
      runPhase('baseline-prisma', baseEnv('prisma', -60_000), rewrite(fetchFn, '/sign-in/email', body), m.io, { nowMs: NOW }),
      /sign-in body carries non-canonical JSON string escapes.*minted session revoked/,
    );
    assert.equal(m.get(), null, 'no state written');
    assert.equal(sessions.size, 0, 'mint self-revoked, no live residue');
  }
  // Get-session escaped session.token: cleanup keeps state.
  {
    const { fetchFn, sessions } = mockFetch();
    const m = memIo();
    await runPhase('baseline-prisma', baseEnv('prisma', -60_000), fetchFn, m.io, { nowMs: NOW });
    const expiresAt = new Date(NOW + 7 * 24 * 3600_000).toISOString();
    await assert.rejects(
      runPhase(
        'cleanup',
        baseEnv('prisma'),
        rewrite(
          fetchFn,
          '/get-session',
          `{"session":{"token":"token-\\u0031","expiresAt":"${expiresAt}","userId":"u1"},"user":{"id":"u1","email":"proof@example.test"}}`,
        ),
        m.io,
        { nowMs: NOW },
      ),
      /get-session body carries non-canonical JSON string escapes; state kept/,
    );
    assert.ok(m.get(), 'state kept on escaped-spelling get-session');
    assert.equal(sessions.size, 1, 'session not signed out behind an escaped body');
    // Sign-out escaped key spelling: not BA sign-out proof.
    await assert.rejects(
      runPhase(
        'cleanup',
        baseEnv('prisma'),
        rewrite(fetchFn, '/sign-out', '{"succ\\u0065ss":true}'),
        m.io,
        { nowMs: NOW },
      ),
      /sign-out body carries non-canonical JSON string escapes; state kept/,
    );
    assert.ok(m.get(), 'state kept on escaped-spelling sign-out');
  }
  // State file escaped phase; evidence escaped result.
  {
    const { fetchFn } = mockFetch();
    const m = memIo();
    await runPhase('baseline-prisma', baseEnv('prisma', -60_000), fetchFn, m.io, { nowMs: NOW });
    const dir = mkdtempSync(join(tmpdir(), 'p58f-esc-'));
    chmodSync(dir, 0o700);
    const statePath = join(dir, 'state.json');
    writeStateFile(statePath, m.get()!);
    const stateText = readFileSync(statePath, 'utf8');
    writeFileSync(
      statePath,
      stateText.replace('"phase":"baseline-prisma"', '"phase":"baseline-\\u0070risma"'),
    );
    chmodSync(statePath, 0o600);
    assert.throws(
      () => readStateFile(statePath),
      /state file carries non-canonical JSON string escapes/,
    );
    const evPath = join(dir, 'evidence.jsonl');
    writeFileSync(
      evPath,
      '{"ts":"2026-12-18T00:00:00.000Z","phase":"preflight","host":"h","adapterAttested":"prisma","bootTs":"2026-12-17T23:59:00.000Z","tokenSha256":null,"expiresAt":null,"result":"P\\u0041SS"}\n',
      { mode: 0o600 },
    );
    assert.throws(
      () => checkEvidencePath(evPath),
      /evidence file contains a line with non-canonical JSON string escapes/,
    );
  }
  // Positive control: JSON.stringify-canonical escapes (quote,
  // backslash, newline/tab, \u0001 control, lone surrogate)
  // and raw non-ASCII in a user name still pass end to end.
  {
    const { fetchFn, sessions } = mockFetch();
    const m = memIo();
    const out = await runPhase(
      'baseline-prisma',
      baseEnv('prisma', -60_000),
      rewrite(
        fetchFn,
        '/sign-in/email',
        JSON.stringify({
          redirect: false,
          token: 'token-1',
          user: {
            id: 'u1',
            email: 'proof@example.test',
            name: 'a"b\\c\nd\te\u0001f\ud800g é😀',
          },
        }),
      ),
      m.io,
      { nowMs: NOW },
    );
    assert.match(out, /PASS baseline-prisma/);
    const cleaned = await runPhase('cleanup', baseEnv('prisma'), fetchFn, m.io, { nowMs: NOW });
    assert.match(cleaned, /PASS cleanup.*revocation verified/);
    assert.equal(m.get(), null);
    assert.equal(sessions.size, 0);
  }
});

test('59F evidence record shape exactness refused', async () => {
  // 47/57/58 F pinned prior evidence lines to newline-terminated
  // JSON with no duplicate keys / non-canonical escapes, but the
  // record shape itself was never pinned (boot line 45 F, state
  // 44/47 F, counted bodies 55 F): '{"result":"PASS"}', a FAIL
  // line, 123, null, [] or a record smuggling a cookie field all
  // passed as harness JSONL, and the next phase appended its PASS
  // into that packet — filed lines no harness phase ever wrote,
  // indistinguishable in shape from real proof. The only writer
  // is evidence() via appendEvidenceFile, so every prior line
  // must be exactly that record: 8 keys, canonical ts, PASS only,
  // phase/adapter/boot/token/expiry cross-fields as constructed.
  const hash = 'a'.repeat(64);
  const expiresAt = bootAt(7 * 24 * 3600_000);
  const rec = (over: Record<string, unknown>): Record<string, unknown> => ({
    ts: bootAt(0),
    phase: 'baseline-prisma',
    host: 'auth-staging.example.test',
    adapterAttested: 'prisma',
    bootTs: bootAt(-60_000),
    tokenSha256: hash,
    expiresAt,
    result: 'PASS',
    ...over,
  });
  const dir = mkdtempSync(join(tmpdir(), 'p59f-evidence-'));
  chmodSync(dir, 0o700);
  const evPath = join(dir, 'evidence.jsonl');
  const writeLines = (lines: string[]) => {
    writeFileSync(evPath, `${lines.join('\n')}\n`, { mode: 0o600 });
    chmodSync(evPath, 0o600);
  };
  // Positive control: one real record per phase, appended through
  // appendEvidenceFile exactly as runPhase writes them.
  const real: EvidenceRecord[] = [
    rec({ phase: 'preflight', tokenSha256: null, expiresAt: null }),
    rec({}),
    rec({ phase: 'verify-drizzle', adapterAttested: 'drizzle' }),
    rec({ phase: 'verify-rollback' }),
    rec({ phase: 'cleanup', adapterAttested: null, bootTs: null }),
  ] as unknown as EvidenceRecord[];
  for (const r of real) appendEvidenceFile(evPath, r);
  checkEvidencePath(evPath);
  assert.equal(readFileSync(evPath, 'utf8').trim().split('\n').length, 5);
  // Every non-record / cross-field-broken line refuses, even
  // beside a real record.
  const bogus = [
    '{"result":"PASS"}',
    JSON.stringify(rec({ result: 'FAIL' })),
    '123',
    'null',
    '[]',
    JSON.stringify(rec({ cookie: 'leaked' })),
    JSON.stringify(rec({ phase: 'baseline-prisma', adapterAttested: 'drizzle' })),
    JSON.stringify(rec({ tokenSha256: null })),
    JSON.stringify(rec({ phase: 'preflight', expiresAt: null })),
    JSON.stringify(rec({ phase: 'cleanup' })),
    JSON.stringify(rec({ ts: 'Dec 18 2026' })),
    JSON.stringify(rec({ tokenSha256: 'A'.repeat(64) })),
    JSON.stringify(rec({ host: 'auth staging.example.test' })),
    JSON.stringify(rec({ phase: 'verify' })),
  ];
  for (const line of bogus) {
    writeLines([JSON.stringify(real[0]), line]);
    assert.throws(
      () => checkEvidencePath(evPath),
      /not a harness evidence record/,
      line,
    );
  }
  const missing = rec({});
  delete missing.bootTs;
  writeLines([JSON.stringify(missing)]);
  assert.throws(() => checkEvidencePath(evPath), /not a harness evidence record/);
  // appendEvidenceFile never writes a record the next phase
  // would refuse; the file is left untouched.
  writeLines([JSON.stringify(real[0])]);
  const before = readFileSync(evPath, 'utf8');
  assert.throws(
    () =>
      appendEvidenceFile(
        evPath,
        rec({ phase: 'preflight', adapterAttested: null, bootTs: null, tokenSha256: null, expiresAt: null }) as unknown as EvidenceRecord,
      ),
    /not the harness evidence shape/,
  );
  assert.equal(readFileSync(evPath, 'utf8'), before);
  // Pre-mint: a bogus prior line refuses baseline before any
  // fetch, so no session is minted behind a corrupt packet.
  writeLines(['{"result":"PASS"}']);
  const { fetchFn, seen } = mockFetch();
  const m = memIo();
  await assert.rejects(
    runPhase('baseline-prisma', baseEnv('prisma', -60_000), fetchFn, {
      ...m.io,
      checkEvidencePath: () => checkEvidencePath(evPath),
      appendEvidence: (r: EvidenceRecord) => appendEvidenceFile(evPath, r),
    }, { nowMs: NOW }),
    /not a harness evidence record/,
  );
  assert.deepEqual(seen, [], 'no fetch behind a non-record evidence line');
  assert.equal(m.get(), null, 'no state written');
});

test('60F inner session/user key exactness refused', async () => {
  // 55 F pinned every counted body's exact TOP-level key set but
  // left the inner session/user objects open, so the smuggled
  // attestation 55 F refused at the top level still passed one
  // level down: get-session {session:{...,adapter:'drizzle'},
  // user:{...,isAdmin:true}} and a sign-in user carrying
  // adapter/password beside id/email. BA 1.7.30
  // parseSessionOutput/parseUserOutput only strip
  // returned:false fields (filterOutputFields), so the inner
  // keys are exactly the adapter row's scalar fields: core +
  // auth-options additionalFields (platformRole) + the
  // registered plugins' schema fields (organization
  // activeOrganizationId, admin impersonatedBy/role/banned/
  // banReason/banExpires, twoFactor twoFactorEnabled,
  // phoneNumber phoneNumber/phoneNumberVerified) — the prisma
  // User/Session models. Anything else is a proxy/wrong-app
  // body, however exact its checked fields. Subsets stay
  // allowed (optional fields may be absent/null per row).
  const rewrite = (fetchFn: typeof fetch, pathPart: string, body: string) =>
    (async (input: string, init?: RequestInit) => {
      const res = await fetchFn(input, init);
      if (String(input).includes(pathPart)) {
        return new Response(body, { status: res.status, headers: res.headers });
      }
      return res;
    }) as typeof fetch;
  const goodUser = { id: 'u1', email: 'proof@example.test' };
  const session = {
    token: 'token-1',
    expiresAt: new Date(NOW + 7 * 24 * 3600_000).toISOString(),
    userId: 'u1',
  };
  // Sign-in mint whose user smuggles adapter/isAdmin/password:
  // refused, mint self-revoked, no state.
  for (const extra of [{ adapter: 'drizzle' }, { isAdmin: true }, { password: 'x' }]) {
    const { fetchFn, sessions } = mockFetch();
    const m = memIo();
    await assert.rejects(
      runPhase(
        'baseline-prisma',
        baseEnv('prisma', -60_000),
        rewrite(fetchFn, '/sign-in/email', JSON.stringify({
          redirect: false,
          token: 'token-1',
          user: { ...goodUser, ...extra },
        })),
        m.io,
        { nowMs: NOW },
      ),
      /sign-in body user carries fields outside the BA output shape.*minted session revoked/,
    );
    assert.equal(m.get(), null, 'no state written');
    assert.equal(sessions.size, 0, 'mint self-revoked, no live residue');
  }
  // Get-session smuggling inside session or user: cleanup keeps
  // state, nothing signed out behind the fake body.
  for (const body of [
    JSON.stringify({ session: { ...session, adapter: 'drizzle' }, user: goodUser }),
    JSON.stringify({ session, user: { ...goodUser, isAdmin: true } }),
    JSON.stringify({ session: { ...session, password: 'x' }, user: goodUser }),
  ]) {
    const { fetchFn, sessions } = mockFetch();
    const m = memIo();
    await runPhase('baseline-prisma', baseEnv('prisma', -60_000), fetchFn, m.io, { nowMs: NOW });
    await assert.rejects(
      runPhase('cleanup', baseEnv('prisma'), rewrite(fetchFn, '/get-session', body), m.io, { nowMs: NOW }),
      /get-session session\/user carries fields outside the BA output shape; state kept/,
    );
    assert.ok(m.get(), 'state kept on inner-smuggled get-session');
    assert.equal(sessions.size, 1, 'session not signed out behind a fake body');
  }
  // Same smuggle on the mint's own get-session: the mint is
  // killed by the fallback sign-out, revocation unproven
  // (the counted read itself is the fake), no state.
  {
    const { fetchFn, sessions } = mockFetch();
    const m = memIo();
    await assert.rejects(
      runPhase(
        'baseline-prisma',
        baseEnv('prisma', -60_000),
        rewrite(fetchFn, '/get-session', JSON.stringify({
          session: { ...session, adapter: 'drizzle' },
          user: goodUser,
        })),
        m.io,
        { nowMs: NOW },
      ),
      /get-session session\/user carries fields outside the BA output shape.*WARNING minted session could NOT be proven revoked/,
    );
    assert.equal(m.get(), null, 'no state written');
    assert.equal(sessions.size, 0, 'fallback sign-out killed the mint');
  }
  // Positive control: the full real row shape (every core +
  // additional + plugin field) passes baseline + cleanup.
  {
    const fullUser = {
      id: 'u1',
      name: 'Proof',
      email: 'proof@example.test',
      emailVerified: true,
      image: null,
      createdAt: bootAt(-86_400_000),
      updatedAt: bootAt(-60_000),
      twoFactorEnabled: false,
      phoneNumber: null,
      phoneNumberVerified: false,
      platformRole: null,
      role: 'user',
      banned: false,
      banReason: null,
      banExpires: null,
    };
    const fullSession = {
      id: 's1',
      expiresAt: new Date(NOW + 7 * 24 * 3600_000).toISOString(),
      token: 'token-1',
      createdAt: bootAt(0),
      updatedAt: bootAt(0),
      ipAddress: '127.0.0.1',
      userAgent: 'harness',
      userId: 'u1',
      activeOrganizationId: null,
      impersonatedBy: null,
    };
    const { fetchFn, sessions } = mockFetch();
    const both = (async (input: string, init?: RequestInit) => {
      const res = await fetchFn(input, init);
      if (String(input).includes('/sign-in/email')) {
        return new Response(
          JSON.stringify({ redirect: false, token: 'token-1', user: fullUser }),
          { status: res.status, headers: res.headers },
        );
      }
      if (String(input).includes('/get-session') && sessions.size > 0) {
        return new Response(
          JSON.stringify({ session: fullSession, user: fullUser }),
          { status: res.status, headers: res.headers },
        );
      }
      return res;
    }) as typeof fetch;
    const m = memIo();
    const out = await runPhase('baseline-prisma', baseEnv('prisma', -60_000), both, m.io, { nowMs: NOW });
    assert.match(out, /PASS baseline-prisma/);
    const cleaned = await runPhase('cleanup', baseEnv('prisma'), both, m.io, { nowMs: NOW });
    assert.match(cleaned, /PASS cleanup.*revocation verified/);
    assert.equal(m.get(), null);
    assert.equal(sessions.size, 0);
  }
});

test('61F inner session/user field-type exactness refused', async () => {
  // 60 F pinned the inner session/user KEY sets; the values
  // were still open, so emailVerified:"true", banned:"false"
  // (truthy string), platformRole:["superadmin"],
  // createdAt:123/"Dec 18 2026" or ipAddress:{} beside the
  // checked id/email/token passed — while any consumer
  // reading those fields by truthiness/type sees a different
  // user/session than the proof attests. Real types are the
  // prisma User/Session column types (String/Boolean/
  // DateTime-as-ISO-instant), null only where nullable;
  // absent stays allowed (60 F subsets).
  const rewrite = (fetchFn: typeof fetch, pathPart: string, body: string) =>
    (async (input: string, init?: RequestInit) => {
      const res = await fetchFn(input, init);
      if (String(input).includes(pathPart)) {
        return new Response(body, { status: res.status, headers: res.headers });
      }
      return res;
    }) as typeof fetch;
  const goodUser = { id: 'u1', email: 'proof@example.test' };
  const session = {
    token: 'token-1',
    expiresAt: new Date(NOW + 7 * 24 * 3600_000).toISOString(),
    userId: 'u1',
  };
  // Sign-in mint whose user carries wrong-typed fields:
  // refused, mint self-revoked, no state.
  for (const extra of [
    { emailVerified: 'true' },
    { banned: 'false' },
    { platformRole: ['superadmin'] },
    { createdAt: 123 },
    { image: 42 },
    { phoneNumberVerified: null },
  ]) {
    const { fetchFn, sessions } = mockFetch();
    const m = memIo();
    await assert.rejects(
      runPhase(
        'baseline-prisma',
        baseEnv('prisma', -60_000),
        rewrite(fetchFn, '/sign-in/email', JSON.stringify({
          redirect: false,
          token: 'token-1',
          user: { ...goodUser, ...extra },
        })),
        m.io,
        { nowMs: NOW },
      ),
      /sign-in body user carries field types outside the BA output shape.*minted session revoked/,
    );
    assert.equal(m.get(), null, 'no state written');
    assert.equal(sessions.size, 0, 'mint self-revoked, no live residue');
  }
  // Get-session wrong-typed inside session or user: cleanup
  // keeps state, nothing signed out behind the fake body.
  for (const body of [
    JSON.stringify({ session: { ...session, createdAt: 'Dec 18 2026' }, user: goodUser }),
    JSON.stringify({ session: { ...session, ipAddress: {} }, user: goodUser }),
    JSON.stringify({ session: { ...session, id: 7 }, user: goodUser }),
    JSON.stringify({ session, user: { ...goodUser, twoFactorEnabled: 0 } }),
    JSON.stringify({ session, user: { ...goodUser, banExpires: 'tomorrow' } }),
    JSON.stringify({ session, user: { ...goodUser, name: null } }),
  ]) {
    const { fetchFn, sessions } = mockFetch();
    const m = memIo();
    await runPhase('baseline-prisma', baseEnv('prisma', -60_000), fetchFn, m.io, { nowMs: NOW });
    await assert.rejects(
      runPhase('cleanup', baseEnv('prisma'), rewrite(fetchFn, '/get-session', body), m.io, { nowMs: NOW }),
      /get-session session\/user carries field types outside the BA output shape; state kept/,
    );
    assert.ok(m.get(), 'state kept on wrong-typed get-session');
    assert.equal(sessions.size, 1, 'session not signed out behind a fake body');
  }
  // Positive control: nullable columns as null, banExpires
  // as a real ISO instant, booleans as booleans — passes
  // baseline + cleanup.
  {
    const fullUser = {
      ...goodUser,
      name: 'Proof',
      emailVerified: false,
      image: null,
      createdAt: bootAt(-86_400_000),
      updatedAt: bootAt(-60_000),
      twoFactorEnabled: null,
      phoneNumber: null,
      phoneNumberVerified: true,
      platformRole: 'user',
      role: null,
      banned: null,
      banReason: null,
      banExpires: bootAt(86_400_000),
    };
    const fullSession = {
      ...session,
      id: 's1',
      createdAt: bootAt(0),
      updatedAt: bootAt(0),
      ipAddress: null,
      userAgent: null,
      activeOrganizationId: 'org-1',
      impersonatedBy: null,
    };
    const { fetchFn, sessions } = mockFetch();
    const both = (async (input: string, init?: RequestInit) => {
      const res = await fetchFn(input, init);
      if (String(input).includes('/sign-in/email')) {
        return new Response(
          JSON.stringify({ redirect: false, token: 'token-1', user: fullUser }),
          { status: res.status, headers: res.headers },
        );
      }
      if (String(input).includes('/get-session') && sessions.size > 0) {
        return new Response(
          JSON.stringify({ session: fullSession, user: fullUser }),
          { status: res.status, headers: res.headers },
        );
      }
      return res;
    }) as typeof fetch;
    const m = memIo();
    const out = await runPhase('baseline-prisma', baseEnv('prisma', -60_000), both, m.io, { nowMs: NOW });
    assert.match(out, /PASS baseline-prisma/);
    const cleaned = await runPhase('cleanup', baseEnv('prisma'), both, m.io, { nowMs: NOW });
    assert.match(cleaned, /PASS cleanup.*revocation verified/);
    assert.equal(m.get(), null);
    assert.equal(sessions.size, 0);
  }
});

test('62F inner date-string canonical spelling refused', async () => {
  // 61 F pinned date fields to a parseable ISO instant; the
  // SPELLING was still open, so offset ("...+06:00"), no-millis
  // and µs-fraction forms of the same instant passed beside the
  // exact keys/types. Neither adapter emits those: Prisma Date
  // and Drizzle timestamp(3) date-mode both reach
  // JSON.stringify as a JS Date, whose only spelling is
  // canonical toISOString() ("...T...sssZ"). An offset/µs
  // spelling is a re-encoding proxy/wrong-app body, and
  // raw-text readers see a different expiresAt than the proof
  // attests — the TZ-form divergence the flip must not add.
  const rewrite = (fetchFn: typeof fetch, pathPart: string, body: string) =>
    (async (input: string, init?: RequestInit) => {
      const res = await fetchFn(input, init);
      if (String(input).includes(pathPart)) {
        return new Response(body, { status: res.status, headers: res.headers });
      }
      return res;
    }) as typeof fetch;
  const goodUser = { id: 'u1', email: 'proof@example.test' };
  const expMs = NOW + 7 * 24 * 3600_000;
  const session = {
    token: 'token-1',
    expiresAt: new Date(expMs).toISOString(),
    userId: 'u1',
  };
  // Same instant, non-canonical spellings.
  const offsetDhaka =
    new Date(expMs + 6 * 3600_000).toISOString().slice(0, -1) + '+06:00';
  const offsetUtc = new Date(expMs).toISOString().slice(0, -1) + '+00:00';
  const noMillis = new Date(expMs).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const micros = new Date(expMs).toISOString().replace(/Z$/, '000Z');
  // Sign-in mint whose user dates are non-canonically spelled:
  // refused, mint self-revoked, no state.
  for (const extra of [
    { createdAt: offsetDhaka },
    { updatedAt: noMillis },
    { banExpires: micros },
  ]) {
    const { fetchFn, sessions } = mockFetch();
    const m = memIo();
    await assert.rejects(
      runPhase(
        'baseline-prisma',
        baseEnv('prisma', -60_000),
        rewrite(fetchFn, '/sign-in/email', JSON.stringify({
          redirect: false,
          token: 'token-1',
          user: { ...goodUser, ...extra },
        })),
        m.io,
        { nowMs: NOW },
      ),
      /sign-in body user carries field types outside the BA output shape.*minted session revoked/,
    );
    assert.equal(m.get(), null, 'no state written');
    assert.equal(sessions.size, 0, 'mint self-revoked, no live residue');
  }
  // Get-session non-canonical inside session or user (incl.
  // expiresAt itself, same instant in +06:00 form): cleanup
  // keeps state, nothing signed out behind the fake body.
  for (const body of [
    JSON.stringify({ session: { ...session, expiresAt: offsetDhaka }, user: goodUser }),
    JSON.stringify({ session: { ...session, createdAt: noMillis }, user: goodUser }),
    JSON.stringify({ session: { ...session, updatedAt: micros }, user: goodUser }),
    JSON.stringify({ session, user: { ...goodUser, createdAt: offsetUtc } }),
    JSON.stringify({ session, user: { ...goodUser, banExpires: offsetDhaka } }),
  ]) {
    const { fetchFn, sessions } = mockFetch();
    const m = memIo();
    await runPhase('baseline-prisma', baseEnv('prisma', -60_000), fetchFn, m.io, { nowMs: NOW });
    await assert.rejects(
      runPhase('cleanup', baseEnv('prisma'), rewrite(fetchFn, '/get-session', body), m.io, { nowMs: NOW }),
      /get-session session\/user carries field types outside the BA output shape; state kept/,
    );
    assert.ok(m.get(), 'state kept on non-canonical-date get-session');
    assert.equal(sessions.size, 1, 'session not signed out behind a fake body');
  }
  // Positive control: canonical toISOString() dates everywhere
  // (the only spelling either adapter emits) passes baseline +
  // cleanup.
  {
    const fullUser = {
      ...goodUser,
      name: 'Proof',
      emailVerified: true,
      createdAt: bootAt(-86_400_000),
      updatedAt: bootAt(-60_000),
      banExpires: bootAt(86_400_000),
    };
    const fullSession = {
      ...session,
      id: 's1',
      createdAt: bootAt(0),
      updatedAt: bootAt(0),
    };
    const { fetchFn, sessions } = mockFetch();
    const both = (async (input: string, init?: RequestInit) => {
      const res = await fetchFn(input, init);
      if (String(input).includes('/sign-in/email')) {
        return new Response(
          JSON.stringify({ redirect: false, token: 'token-1', user: fullUser }),
          { status: res.status, headers: res.headers },
        );
      }
      if (String(input).includes('/get-session') && sessions.size > 0) {
        return new Response(
          JSON.stringify({ session: fullSession, user: fullUser }),
          { status: res.status, headers: res.headers },
        );
      }
      return res;
    }) as typeof fetch;
    const m = memIo();
    const out = await runPhase('baseline-prisma', baseEnv('prisma', -60_000), both, m.io, { nowMs: NOW });
    assert.match(out, /PASS baseline-prisma/);
    const cleaned = await runPhase('cleanup', baseEnv('prisma'), both, m.io, { nowMs: NOW });
    assert.match(cleaned, /PASS cleanup.*revocation verified/);
    assert.equal(m.get(), null);
    assert.equal(sessions.size, 0);
  }
});

test('63F inner date-order coherence refused', async () => {
  // 62 F pinned each date field's canonical spelling; the
  // instants could still order impossibly beside the exact
  // keys/types/spellings — session createdAt after
  // expiresAt, session/user updatedAt before createdAt,
  // session updatedAt after expiresAt. No real row orders
  // that way on either adapter (createdAt = updatedAt = now
  // at creation, updates only advance updatedAt, sliding
  // refresh extends expiresAt with it, expiresAt is
  // creation + expiresIn); a swapped createdAt/updatedAt
  // column mapping on the flip emits exactly this for any
  // row updated since creation. Present fields only (60 F
  // subsets stay allowed, banExpires unpinned — a lapsed
  // ban retains a past banExpires).
  const rewrite = (fetchFn: typeof fetch, pathPart: string, body: string) =>
    (async (input: string, init?: RequestInit) => {
      const res = await fetchFn(input, init);
      if (String(input).includes(pathPart)) {
        return new Response(body, { status: res.status, headers: res.headers });
      }
      return res;
    }) as typeof fetch;
  const goodUser = { id: 'u1', email: 'proof@example.test' };
  const expMs = NOW + 7 * 24 * 3600_000;
  const session = {
    token: 'token-1',
    expiresAt: new Date(expMs).toISOString(),
    userId: 'u1',
  };
  // Sign-in mint whose user was updated before it was
  // created (incl. by 1ms): refused, mint self-revoked,
  // no state.
  for (const extra of [
    { createdAt: bootAt(-60_000), updatedAt: bootAt(-86_400_000) },
    { createdAt: bootAt(0), updatedAt: bootAt(-1) },
  ]) {
    const { fetchFn, sessions } = mockFetch();
    const m = memIo();
    await assert.rejects(
      runPhase(
        'baseline-prisma',
        baseEnv('prisma', -60_000),
        rewrite(fetchFn, '/sign-in/email', JSON.stringify({
          redirect: false,
          token: 'token-1',
          user: { ...goodUser, ...extra },
        })),
        m.io,
        { nowMs: NOW },
      ),
      /sign-in body user carries incoherent date ordering outside the BA output shape.*minted session revoked/,
    );
    assert.equal(m.get(), null, 'no state written');
    assert.equal(sessions.size, 0, 'mint self-revoked, no live residue');
  }
  // Get-session incoherent inside session or user: cleanup
  // keeps state, nothing signed out behind the fake body.
  for (const body of [
    JSON.stringify({
      session: {
        ...session,
        createdAt: new Date(expMs + 86_400_000).toISOString(),
        updatedAt: new Date(expMs + 86_400_000).toISOString(),
      },
      user: goodUser,
    }),
    JSON.stringify({
      session: { ...session, createdAt: bootAt(0), updatedAt: bootAt(-60_000) },
      user: goodUser,
    }),
    JSON.stringify({
      session: {
        ...session,
        createdAt: bootAt(0),
        updatedAt: new Date(expMs + 1000).toISOString(),
      },
      user: goodUser,
    }),
    JSON.stringify({
      session,
      user: {
        ...goodUser,
        createdAt: bootAt(-60_000),
        updatedAt: bootAt(-86_400_000),
      },
    }),
  ]) {
    const { fetchFn, sessions } = mockFetch();
    const m = memIo();
    await runPhase('baseline-prisma', baseEnv('prisma', -60_000), fetchFn, m.io, { nowMs: NOW });
    await assert.rejects(
      runPhase('cleanup', baseEnv('prisma'), rewrite(fetchFn, '/get-session', body), m.io, { nowMs: NOW }),
      /get-session session\/user carries incoherent date ordering outside the BA output shape; state kept/,
    );
    assert.ok(m.get(), 'state kept on incoherent-date get-session');
    assert.equal(sessions.size, 1, 'session not signed out behind a fake body');
  }
  // Positive control: createdAt = updatedAt at mint,
  // user created before updated, lapsed-ban banExpires in
  // the past (unpinned) — passes baseline + cleanup.
  {
    const fullUser = {
      ...goodUser,
      name: 'Proof',
      emailVerified: true,
      createdAt: bootAt(-86_400_000),
      updatedAt: bootAt(-60_000),
      banned: false,
      banExpires: bootAt(-86_400_000),
    };
    const fullSession = {
      ...session,
      id: 's1',
      createdAt: bootAt(0),
      updatedAt: bootAt(0),
    };
    const { fetchFn, sessions } = mockFetch();
    const both = (async (input: string, init?: RequestInit) => {
      const res = await fetchFn(input, init);
      if (String(input).includes('/sign-in/email')) {
        return new Response(
          JSON.stringify({ redirect: false, token: 'token-1', user: fullUser }),
          { status: res.status, headers: res.headers },
        );
      }
      if (String(input).includes('/get-session') && sessions.size > 0) {
        return new Response(
          JSON.stringify({ session: fullSession, user: fullUser }),
          { status: res.status, headers: res.headers },
        );
      }
      return res;
    }) as typeof fetch;
    const m = memIo();
    const out = await runPhase('baseline-prisma', baseEnv('prisma', -60_000), both, m.io, { nowMs: NOW });
    assert.match(out, /PASS baseline-prisma/);
    const cleaned = await runPhase('cleanup', baseEnv('prisma'), both, m.io, { nowMs: NOW });
    assert.match(cleaned, /PASS cleanup.*revocation verified/);
    assert.equal(m.get(), null);
    assert.equal(sessions.size, 0);
  }
});

test('64F cross-object date coherence refused', async () => {
  // 63 F ordered each object's dates internally; the pair
  // could still order impossibly beside the exact
  // keys/types/spellings — a session created/updated/
  // expiring before its own user was created. No real pair
  // orders that way on either adapter (Session.userId
  // FK-references User, so the user exists before any
  // session for it can be minted); a join/column mapping
  // mixing user and session rows on the flip emits exactly
  // this. Present fields only (60 F subsets stay allowed,
  // user.updatedAt/banExpires unpinned against the session).
  const rewrite = (fetchFn: typeof fetch, pathPart: string, body: string) =>
    (async (input: string, init?: RequestInit) => {
      const res = await fetchFn(input, init);
      if (String(input).includes(pathPart)) {
        return new Response(body, { status: res.status, headers: res.headers });
      }
      return res;
    }) as typeof fetch;
  const goodUser = { id: 'u1', email: 'proof@example.test' };
  const expMs = NOW + 7 * 24 * 3600_000;
  const session = {
    token: 'token-1',
    expiresAt: new Date(expMs).toISOString(),
    userId: 'u1',
  };
  // Sign-in mint whose body user was created after the
  // resolved session (createdAt/updatedAt at NOW, expiry
  // NOW+7d; incl. 1ms after session creation): refused,
  // mint self-revoked, no state. The resolved get-session
  // user carries no createdAt here, so only the mint-body
  // cross check against the resolved session dates (the
  // full session row BA returns) can catch it.
  for (const extra of [
    { createdAt: bootAt(86_400_000), updatedAt: bootAt(86_400_000) },
    { createdAt: bootAt(1), updatedAt: bootAt(1) },
    {
      createdAt: new Date(expMs + 1000).toISOString(),
      updatedAt: new Date(expMs + 1000).toISOString(),
    },
  ]) {
    const { fetchFn, sessions } = mockFetch();
    const m = memIo();
    const mintFetch = (async (input: string, init?: RequestInit) => {
      const res = await fetchFn(input, init);
      if (String(input).includes('/sign-in/email')) {
        return new Response(JSON.stringify({
          redirect: false,
          token: 'token-1',
          user: { ...goodUser, ...extra },
        }), { status: res.status, headers: res.headers });
      }
      if (String(input).includes('/get-session') && sessions.size > 0) {
        return new Response(JSON.stringify({
          session: { ...session, createdAt: bootAt(0), updatedAt: bootAt(0) },
          user: goodUser,
        }), { status: res.status, headers: res.headers });
      }
      return res;
    }) as typeof fetch;
    await assert.rejects(
      runPhase(
        'baseline-prisma',
        baseEnv('prisma', -60_000),
        mintFetch,
        m.io,
        { nowMs: NOW },
      ),
      /sign-in body user carries incoherent date ordering outside the BA output shape.*minted session revoked/,
    );
    assert.equal(m.get(), null, 'no state written');
    assert.equal(sessions.size, 0, 'mint self-revoked, no live residue');
  }
  // Get-session session predating its user (created before
  // user, updated before user, or expiring before user
  // created): cleanup keeps state, nothing signed out
  // behind the fake body.
  for (const body of [
    JSON.stringify({
      session: { ...session, createdAt: bootAt(-86_400_000), updatedAt: bootAt(-86_400_000) },
      user: { ...goodUser, createdAt: bootAt(-60_000), updatedAt: bootAt(-60_000) },
    }),
    JSON.stringify({
      session: { ...session, createdAt: bootAt(-86_400_000), updatedAt: bootAt(-120_000) },
      user: { ...goodUser, createdAt: bootAt(-60_000), updatedAt: bootAt(-60_000) },
    }),
    JSON.stringify({
      session,
      user: {
        ...goodUser,
        createdAt: new Date(expMs + 1000).toISOString(),
        updatedAt: new Date(expMs + 1000).toISOString(),
      },
    }),
  ]) {
    const { fetchFn, sessions } = mockFetch();
    const m = memIo();
    await runPhase('baseline-prisma', baseEnv('prisma', -60_000), fetchFn, m.io, { nowMs: NOW });
    await assert.rejects(
      runPhase('cleanup', baseEnv('prisma'), rewrite(fetchFn, '/get-session', body), m.io, { nowMs: NOW }),
      /get-session session\/user carries incoherent date ordering outside the BA output shape; state kept/,
    );
    assert.ok(m.get(), 'state kept on cross-incoherent get-session');
    assert.equal(sessions.size, 1, 'session not signed out behind a fake body');
  }
  // Positive control: user created before the session,
  // user updated after session creation and a lapsed-ban
  // banExpires before it (both unpinned) — passes baseline
  // + cleanup. Equal user/session createdAt also passes
  // (same-ms signup+mint).
  {
    const fullUser = {
      ...goodUser,
      name: 'Proof',
      emailVerified: true,
      createdAt: bootAt(0),
      updatedAt: bootAt(86_400_000),
      banned: false,
      banExpires: bootAt(-86_400_000),
    };
    const fullSession = {
      ...session,
      id: 's1',
      createdAt: bootAt(0),
      updatedAt: bootAt(0),
    };
    const { fetchFn, sessions } = mockFetch();
    const both = (async (input: string, init?: RequestInit) => {
      const res = await fetchFn(input, init);
      if (String(input).includes('/sign-in/email')) {
        return new Response(
          JSON.stringify({ redirect: false, token: 'token-1', user: fullUser }),
          { status: res.status, headers: res.headers },
        );
      }
      if (String(input).includes('/get-session') && sessions.size > 0) {
        return new Response(
          JSON.stringify({ session: fullSession, user: fullUser }),
          { status: res.status, headers: res.headers },
        );
      }
      return res;
    }) as typeof fetch;
    const m = memIo();
    const out = await runPhase('baseline-prisma', baseEnv('prisma', -60_000), both, m.io, { nowMs: NOW });
    assert.match(out, /PASS baseline-prisma/);
    const cleaned = await runPhase('cleanup', baseEnv('prisma'), both, m.io, { nowMs: NOW });
    assert.match(cleaned, /PASS cleanup.*revocation verified/);
    assert.equal(m.get(), null);
    assert.equal(sessions.size, 0);
  }
});

test('65F session lifetime-span coherence refused', async () => {
  // 64 F ordered the session/user pair; the session SPAN
  // could still exceed the 7d expiresIn policy beside the
  // exact keys/types/spellings/orderings — expiresAt more
  // than 7d after the session's own updatedAt. No real row
  // spans that way on either adapter (BA creation and
  // sliding refresh both compute expiresAt = now + 7d
  // before binding updatedAt = now; every other session
  // update only advances updatedAt, shrinking the span);
  // a TZ-shifted updatedAt or mixed-row expiresAt mapping
  // on the flip emits exactly this. Present fields only
  // (60 F subsets stay allowed, createdAt unpinned — a
  // refreshed session expires >7d after creation).
  const rewrite = (fetchFn: typeof fetch, pathPart: string, body: string) =>
    (async (input: string, init?: RequestInit) => {
      const res = await fetchFn(input, init);
      if (String(input).includes(pathPart)) {
        return new Response(body, { status: res.status, headers: res.headers });
      }
      return res;
    }) as typeof fetch;
  const goodUser = { id: 'u1', email: 'proof@example.test' };
  const expMs = NOW + 7 * 24 * 3600_000;
  const session = {
    token: 'token-1',
    expiresAt: new Date(expMs).toISOString(),
    userId: 'u1',
  };
  // Mint whose resolved session spans over 7d from its
  // updatedAt (incl. by 1ms): refused, mint self-revoked,
  // no state. Internal/cross ordering all coherent here,
  // so only the span check can catch it.
  for (const extra of [
    { createdAt: bootAt(-1), updatedAt: bootAt(-1) },
    { createdAt: bootAt(-86_400_000), updatedAt: bootAt(-86_400_000) },
    {
      createdAt: bootAt(-30 * 86_400_000),
      updatedAt: bootAt(-30 * 86_400_000),
    },
  ]) {
    const { fetchFn, sessions } = mockFetch();
    const m = memIo();
    // First get-session only: the self-revocation pre-check
    // must see the real body so revocation stays provable.
    let getSessions = 0;
    const mintFetch = (async (input: string, init?: RequestInit) => {
      const res = await fetchFn(input, init);
      if (String(input).includes('/get-session') && ++getSessions === 1) {
        return new Response(
          JSON.stringify({ session: { ...session, ...extra }, user: goodUser }),
          { status: res.status, headers: res.headers },
        );
      }
      return res;
    }) as typeof fetch;
    await assert.rejects(
      runPhase(
        'baseline-prisma',
        baseEnv('prisma', -60_000),
        mintFetch,
        m.io,
        { nowMs: NOW },
      ),
      /get-session session\/user carries incoherent date ordering outside the BA output shape.*minted session revoked/,
    );
    assert.equal(m.get(), null, 'no state written');
    assert.equal(sessions.size, 0, 'mint self-revoked, no live residue');
  }
  // Get-session over-long span at cleanup: state kept,
  // nothing signed out behind the fake body.
  for (const body of [
    JSON.stringify({
      session: { ...session, createdAt: bootAt(-1), updatedAt: bootAt(-1) },
      user: goodUser,
    }),
    JSON.stringify({
      session: {
        ...session,
        createdAt: bootAt(-86_400_000),
        updatedAt: bootAt(-3_600_000),
        expiresAt: new Date(expMs + 3_600_000).toISOString(),
      },
      user: { ...goodUser, createdAt: bootAt(-2 * 86_400_000), updatedAt: bootAt(-2 * 86_400_000) },
    }),
  ]) {
    const { fetchFn, sessions } = mockFetch();
    const m = memIo();
    await runPhase('baseline-prisma', baseEnv('prisma', -60_000), fetchFn, m.io, { nowMs: NOW });
    await assert.rejects(
      runPhase('cleanup', baseEnv('prisma'), rewrite(fetchFn, '/get-session', body), m.io, { nowMs: NOW }),
      /get-session session\/user carries incoherent date ordering outside the BA output shape; state kept/,
    );
    assert.ok(m.get(), 'state kept on over-long-span get-session');
    assert.equal(sessions.size, 1, 'session not signed out behind a fake body');
  }
  // Positive controls: span exactly 7d (fresh mint), span
  // under 7d (org-update advanced updatedAt), and a
  // refreshed session created 30d ago whose span from
  // updatedAt is exactly 7d (createdAt unpinned) — pass
  // baseline + cleanup.
  for (const fullSession of [
    { ...session, id: 's1', createdAt: bootAt(0), updatedAt: bootAt(0) },
    {
      ...session,
      id: 's1',
      createdAt: bootAt(0),
      updatedAt: bootAt(60_000),
    },
    {
      ...session,
      id: 's1',
      createdAt: bootAt(-30 * 86_400_000),
      updatedAt: bootAt(0),
    },
  ]) {
    const fullUser = {
      ...goodUser,
      name: 'Proof',
      emailVerified: true,
      createdAt: bootAt(-31 * 86_400_000),
      updatedAt: bootAt(-31 * 86_400_000),
    };
    const { fetchFn, sessions } = mockFetch();
    const both = (async (input: string, init?: RequestInit) => {
      const res = await fetchFn(input, init);
      if (String(input).includes('/sign-in/email')) {
        return new Response(
          JSON.stringify({ redirect: false, token: 'token-1', user: fullUser }),
          { status: res.status, headers: res.headers },
        );
      }
      if (String(input).includes('/get-session') && sessions.size > 0) {
        return new Response(
          JSON.stringify({ session: fullSession, user: fullUser }),
          { status: res.status, headers: res.headers },
        );
      }
      return res;
    }) as typeof fetch;
    const m = memIo();
    const out = await runPhase('baseline-prisma', baseEnv('prisma', -60_000), both, m.io, { nowMs: NOW });
    assert.match(out, /PASS baseline-prisma/);
    const cleaned = await runPhase('cleanup', baseEnv('prisma'), both, m.io, { nowMs: NOW });
    assert.match(cleaned, /PASS cleanup.*revocation verified/);
    assert.equal(m.get(), null);
    assert.equal(sessions.size, 0);
  }
});

test('66F identity-string exactness refused', async () => {
  // 61 F pinned the inner values to the column types; an
  // identity field could still be a string no row holds
  // beside the exact keys/types/spellings/orderings/span —
  // session.id:"", user.id:" u1 " beside a userId-less
  // session, activeOrganizationId:"",
  // impersonatedBy:"  "/" u1 ". No real row carries those
  // on either adapter (BA generateId and referenced
  // user/org row ids are non-empty and unpadded; the
  // nullable pair is null-or-a-real-id, never ""); a
  // column mapping defaulting a missing join value to ""
  // instead of null on the flip emits exactly this.
  // Present fields only (60 F subsets stay allowed).
  const rewrite = (fetchFn: typeof fetch, pathPart: string, body: string) =>
    (async (input: string, init?: RequestInit) => {
      const res = await fetchFn(input, init);
      if (String(input).includes(pathPart)) {
        return new Response(body, { status: res.status, headers: res.headers });
      }
      return res;
    }) as typeof fetch;
  const goodUser = { id: 'u1', email: 'proof@example.test' };
  const expMs = NOW + 7 * 24 * 3600_000;
  const session = {
    id: 's1',
    token: 'token-1',
    expiresAt: new Date(expMs).toISOString(),
    createdAt: bootAt(0),
    updatedAt: bootAt(0),
    userId: 'u1',
    activeOrganizationId: null,
    impersonatedBy: null,
  };
  const badBodies = [
    { session: { ...session, id: '' }, user: goodUser },
    { session: { ...session, id: ' s1 ' }, user: goodUser },
    // Padded user.id beside a userId-less session subset
    // (empty user.id already refuses as unresolved, and a
    // padded user.id beside session.userId as 45 F mixed).
    {
      session: { ...session, userId: undefined },
      user: { ...goodUser, id: ' u1 ' },
    },
    // Padded session.userId beside an id-less user subset
    // (a padded user.id beside session.userId already
    // refuses as 45 F mixed identity, earlier).
    {
      session: { ...session, userId: ' u1 ' },
      user: { email: 'proof@example.test' },
    },
    { session: { ...session, activeOrganizationId: '' }, user: goodUser },
    { session: { ...session, impersonatedBy: '  ' }, user: goodUser },
    { session: { ...session, impersonatedBy: 'admin-1 ' }, user: goodUser },
  ];
  // Mint whose resolved session/user carries an empty or
  // padded identity: refused, mint self-revoked, no state.
  // Keys/types/dates/span all coherent here, so only the
  // identity-string check can catch it.
  for (const bad of badBodies) {
    const { fetchFn, sessions } = mockFetch();
    const m = memIo();
    // First get-session only: the self-revocation pre-check
    // must see the real body so revocation stays provable.
    let getSessions = 0;
    const mintFetch = (async (input: string, init?: RequestInit) => {
      const res = await fetchFn(input, init);
      if (String(input).includes('/get-session') && ++getSessions === 1) {
        return new Response(JSON.stringify(bad), {
          status: res.status,
          headers: res.headers,
        });
      }
      return res;
    }) as typeof fetch;
    await assert.rejects(
      runPhase(
        'baseline-prisma',
        baseEnv('prisma', -60_000),
        mintFetch,
        m.io,
        { nowMs: NOW },
      ),
      /get-session session\/user carries incoherent date ordering outside the BA output shape.*minted session revoked/,
    );
    assert.equal(m.get(), null, 'no state written');
    assert.equal(sessions.size, 0, 'mint self-revoked, no live residue');
  }
  // Empty/padded identity at cleanup: state kept, nothing
  // signed out behind the fake body.
  for (const bad of badBodies) {
    const { fetchFn, sessions } = mockFetch();
    const m = memIo();
    await runPhase('baseline-prisma', baseEnv('prisma', -60_000), fetchFn, m.io, { nowMs: NOW });
    await assert.rejects(
      runPhase(
        'cleanup',
        baseEnv('prisma'),
        rewrite(fetchFn, '/get-session', JSON.stringify(bad)),
        m.io,
        { nowMs: NOW },
      ),
      /get-session session\/user carries incoherent date ordering outside the BA output shape; state kept/,
    );
    assert.ok(m.get(), 'state kept on empty/padded-identity get-session');
    assert.equal(sessions.size, 1, 'session not signed out behind a fake body');
  }
  // Positive controls: real ids with null org/impersonator,
  // real org + impersonator ids, and an id-less subset
  // session (60 F) — pass baseline + cleanup.
  for (const fullSession of [
    session,
    { ...session, activeOrganizationId: 'org-1', impersonatedBy: 'admin-1' },
    {
      token: 'token-1',
      expiresAt: new Date(expMs).toISOString(),
      userId: 'u1',
    },
  ]) {
    const fullUser = {
      ...goodUser,
      name: 'Proof',
      emailVerified: true,
      createdAt: bootAt(-86_400_000),
      updatedAt: bootAt(-86_400_000),
    };
    const { fetchFn, sessions } = mockFetch();
    const both = (async (input: string, init?: RequestInit) => {
      const res = await fetchFn(input, init);
      if (String(input).includes('/sign-in/email')) {
        return new Response(
          JSON.stringify({ redirect: false, token: 'token-1', user: fullUser }),
          { status: res.status, headers: res.headers },
        );
      }
      if (String(input).includes('/get-session') && sessions.size > 0) {
        return new Response(
          JSON.stringify({ session: fullSession, user: fullUser }),
          { status: res.status, headers: res.headers },
        );
      }
      return res;
    }) as typeof fetch;
    const m = memIo();
    const out = await runPhase('baseline-prisma', baseEnv('prisma', -60_000), both, m.io, { nowMs: NOW });
    assert.match(out, /PASS baseline-prisma/);
    const cleaned = await runPhase('cleanup', baseEnv('prisma'), both, m.io, { nowMs: NOW });
    assert.match(cleaned, /PASS cleanup.*revocation verified/);
    assert.equal(m.get(), null);
    assert.equal(sessions.size, 0);
  }
});
