// Packet 37 batch F: staging session-preservation proof harness.
//
// PREP ONLY. This file changes no flags, restarts nothing and touches
// no database directly. An operator runs it three times against the
// STAGING auth host, flipping/rolling back the env + restarting auth
// BETWEEN phases (see docs/DRIZZLE-P37F-AUTH-PROOF.md):
//
//   baseline-prisma   flags OFF (exact Prisma path): sign in, save the
//                     minted cookie + token hash + expiry to a 0600
//                     state file.
//   verify-drizzle    after master+auth.adapter=true + restart: the
//                     SAME cookie must resolve the SAME token/expiry
//                     with disableCookieCache=true (forces the DB read;
//                     the 300s compact cookie cache must not be what
//                     "proves" preservation), then a fresh sign-in
//                     mints the Drizzle-side cookie for rollback.
//   verify-rollback   after flag OFF + restart: the Drizzle-minted
//                     cookie resolves the same token/expiry on Prisma.
//   cleanup           sign out with the saved cookie, delete state.
//
// Fail-closed guards: exact confirm string, exact allowlisted host,
// https (http only for localhost rehearsal), no URL credentials/query,
// operator-supplied boot-log line whose adapter matches the phase
// (attestation, labelled as such in output — /health does not expose
// the adapter, so this harness never claims to observe it directly).
// Secrets (password, cookie, token) are never printed; only SHA-256
// prefixes. The state file DOES contain the live cookie: 0600,
// delete via cleanup, never commit/share it.
import { createHash } from 'node:crypto';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const CONFIRM = 'staging-session-preservation';
export type Phase =
  | 'baseline-prisma'
  | 'verify-drizzle'
  | 'verify-rollback'
  | 'cleanup';

export interface ProofState {
  version: 1;
  host: string;
  phase: Phase;
  cookie: string;
  tokenSha256: string;
  userIdSha256: string;
  expiresAt: string;
  mintedAt: string;
}

export interface HarnessEnv {
  [key: string]: string | undefined;
}

const sha256 = (v: string): string =>
  createHash('sha256').update(v).digest('hex');

export function expectedAdapter(phase: Phase): 'prisma' | 'drizzle' | null {
  if (phase === 'baseline-prisma' || phase === 'verify-rollback') return 'prisma';
  if (phase === 'verify-drizzle') return 'drizzle';
  return null;
}

/** Validate every guard; throws with an operator-actionable message. */
export function validateEnv(env: HarnessEnv, phase: Phase): URL {
  if (env.AUTH_STAGING_PROOF_CONFIRM !== CONFIRM) {
    throw new Error(`set AUTH_STAGING_PROOF_CONFIRM=${CONFIRM} to run`);
  }
  const raw = env.AUTH_STAGING_BASE_URL;
  if (!raw) throw new Error('AUTH_STAGING_BASE_URL is required');
  const url = new URL(raw);
  if (url.username || url.password) throw new Error('base URL must not carry credentials');
  if (url.search || url.hash) throw new Error('base URL must not carry query/hash');
  if (url.pathname !== '/' && url.pathname !== '') {
    throw new Error('base URL must be an origin only (no path)');
  }
  const isLocal = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
  if (url.protocol !== 'https:' && !(isLocal && url.protocol === 'http:')) {
    throw new Error('base URL must be https (http only for localhost rehearsal)');
  }
  const allowed = env.AUTH_STAGING_ALLOWED_HOST;
  if (!allowed) throw new Error('AUTH_STAGING_ALLOWED_HOST is required (exact host)');
  if (url.host !== allowed) {
    throw new Error(`host ${url.host} != AUTH_STAGING_ALLOWED_HOST ${allowed}`);
  }
  const adapter = expectedAdapter(phase);
  if (adapter) {
    const line = env.AUTH_STAGING_ADAPTER_LOG_LINE;
    if (!line) {
      throw new Error(
        'AUTH_STAGING_ADAPTER_LOG_LINE is required: paste the auth.database.adapter boot log line from the CURRENT staging process',
      );
    }
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(line) as Record<string, unknown>;
    } catch {
      throw new Error('AUTH_STAGING_ADAPTER_LOG_LINE is not JSON');
    }
    if (parsed.msg !== 'auth.database.adapter') {
      throw new Error('boot log line msg != auth.database.adapter');
    }
    if (parsed.adapter !== adapter) {
      throw new Error(
        `boot log adapter=${String(parsed.adapter)} but phase ${phase} requires ${adapter}; flip/restart first`,
      );
    }
    const closures = parsed.closures as Record<string, unknown> | undefined;
    if (!closures || closures['auth.adapter'] !== (adapter === 'drizzle')) {
      throw new Error('boot log closures["auth.adapter"] does not match phase');
    }
  }
  return url;
}

interface SessionBody {
  session?: { token?: string; expiresAt?: string; userId?: string };
  user?: { id?: string; email?: string };
}

type FetchFn = typeof fetch;

async function call(
  fetchFn: FetchFn,
  url: URL,
  path: string,
  init: { method?: string; body?: unknown; cookie?: string } = {},
): Promise<{ status: number; json: SessionBody | null; setCookie: string[] }> {
  const headers: Record<string, string> = {
    origin: url.origin,
    'content-type': 'application/json',
  };
  if (init.cookie) headers.cookie = init.cookie;
  const res = await fetchFn(`${url.origin}${path}`, {
    method: init.method ?? (init.body !== undefined ? 'POST' : 'GET'),
    headers,
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    redirect: 'manual',
  });
  const text = await res.text();
  let json: SessionBody | null = null;
  try {
    json = JSON.parse(text) as SessionBody;
  } catch {
    json = null;
  }
  return { status: res.status, json, setCookie: res.headers.getSetCookie?.() ?? [] };
}

function cookiePair(setCookie: string[]): string {
  const pairs = setCookie
    .map((sc) => sc.split(';')[0].trim())
    .filter((p) => p.includes('=') && !p.endsWith('='));
  if (!pairs.some((p) => p.includes('session'))) {
    throw new Error('sign-in returned no session cookie');
  }
  return pairs.join('; ');
}

async function health(fetchFn: FetchFn, url: URL): Promise<void> {
  const r = await call(fetchFn, url, '/health');
  if (r.status !== 200) throw new Error(`/health status ${r.status}, expected 200`);
}

/** DB-forced session read: cookie cache must not mask a broken swap. */
async function getSession(
  fetchFn: FetchFn,
  url: URL,
  cookie: string,
): Promise<{ token: string; expiresAt: string; userId: string }> {
  const r = await call(
    fetchFn,
    url,
    '/api/better-auth/get-session?disableCookieCache=true',
    { cookie },
  );
  const token = r.json?.session?.token;
  const expiresAt = r.json?.session?.expiresAt;
  const userId = r.json?.user?.id ?? r.json?.session?.userId;
  if (r.status !== 200 || !token || !expiresAt || !userId) {
    throw new Error(`get-session (disableCookieCache) status ${r.status}, session unresolved`);
  }
  return { token, expiresAt: new Date(expiresAt).toISOString(), userId };
}

async function signIn(
  fetchFn: FetchFn,
  url: URL,
  env: HarnessEnv,
): Promise<ProofState> {
  const email = env.AUTH_STAGING_PROOF_EMAIL;
  const password = env.AUTH_STAGING_PROOF_PASSWORD;
  if (!email || !password) {
    throw new Error('AUTH_STAGING_PROOF_EMAIL/PASSWORD required (dedicated staging proof account)');
  }
  const r = await call(fetchFn, url, '/api/better-auth/sign-in/email', {
    body: { email, password },
  });
  if (r.status !== 200) throw new Error(`sign-in status ${r.status}, expected 200`);
  const cookie = cookiePair(r.setCookie);
  const s = await getSession(fetchFn, url, cookie);
  return {
    version: 1,
    host: url.host,
    phase: 'baseline-prisma',
    cookie,
    tokenSha256: sha256(s.token),
    userIdSha256: sha256(s.userId),
    expiresAt: s.expiresAt,
    mintedAt: new Date().toISOString(),
  };
}

function assertPreserved(state: ProofState, s: { token: string; expiresAt: string; userId: string }): void {
  if (sha256(s.token) !== state.tokenSha256) {
    throw new Error('session token changed across flip/restart — preservation FAILED');
  }
  if (sha256(s.userId) !== state.userIdSha256) {
    throw new Error('session user changed across flip/restart — preservation FAILED');
  }
  // Exact expiry: phases must run inside the 1d updateAge window
  // (auth-options.ts); a slid expiry means re-run the sequence, not
  // a pass with a weaker assertion.
  if (s.expiresAt !== state.expiresAt) {
    throw new Error(
      `session expiry changed (${state.expiresAt} -> ${s.expiresAt}); if >1d elapsed (updateAge slide) re-run from baseline, else preservation FAILED`,
    );
  }
}

export async function runPhase(
  phase: Phase,
  env: HarnessEnv,
  fetchFn: FetchFn = fetch,
  io: {
    readState: () => ProofState;
    writeState: (s: ProofState) => void;
    deleteState: () => void;
  },
): Promise<string> {
  const url = validateEnv(env, phase);
  await health(fetchFn, url);
  if (phase === 'baseline-prisma') {
    const state = await signIn(fetchFn, url, env);
    io.writeState(state);
    return `PASS baseline-prisma host=${url.host} adapter=prisma(attested) tokenSha256=${state.tokenSha256.slice(0, 12)} expiresAt=${state.expiresAt}`;
  }
  const state = io.readState();
  if (state.version !== 1 || state.host !== url.host) {
    throw new Error('state file host/version mismatch — re-run baseline on this host');
  }
  if (phase === 'cleanup') {
    const r = await call(fetchFn, url, '/api/better-auth/sign-out', {
      body: {},
      cookie: state.cookie,
    });
    if (r.status !== 200) throw new Error(`sign-out status ${r.status}, expected 200`);
    io.deleteState();
    return `PASS cleanup host=${url.host} session signed out, state deleted`;
  }
  const wantPrev = phase === 'verify-drizzle' ? 'baseline-prisma' : 'verify-drizzle';
  if (state.phase !== wantPrev) {
    throw new Error(`state phase=${state.phase}, expected ${wantPrev}; phases out of order`);
  }
  // The preservation assertion FIRST, with the pre-flip cookie.
  const s = await getSession(fetchFn, url, state.cookie);
  assertPreserved(state, s);
  if (phase === 'verify-rollback') {
    const next = { ...state, phase };
    io.writeState(next);
    return `PASS verify-rollback host=${url.host} adapter=prisma(attested) tokenSha256=${state.tokenSha256.slice(0, 12)} expiresAt=${state.expiresAt} (Drizzle-minted session survived rollback)`;
  }
  // verify-drizzle: mint the Drizzle-side session rollback must keep.
  const fresh = await signIn(fetchFn, url, env);
  if (fresh.tokenSha256 === state.tokenSha256) {
    throw new Error('fresh sign-in reused the baseline token — cannot prove rollback direction');
  }
  io.writeState({ ...fresh, phase });
  return `PASS verify-drizzle host=${url.host} adapter=drizzle(attested) preservedTokenSha256=${state.tokenSha256.slice(0, 12)} expiresAt=${state.expiresAt} newTokenSha256=${fresh.tokenSha256.slice(0, 12)}`;
}

async function main(): Promise<void> {
  const phase = process.argv[2] as Phase | undefined;
  const phases: Phase[] = ['baseline-prisma', 'verify-drizzle', 'verify-rollback', 'cleanup'];
  if (!phase || !phases.includes(phase)) {
    throw new Error(`usage: staging-session-preservation <${phases.join('|')}>`);
  }
  const statePath = process.env.AUTH_STAGING_PROOF_STATE;
  if (!statePath) throw new Error('AUTH_STAGING_PROOF_STATE is required (0600 state file path)');
  const out = await runPhase(phase, process.env, fetch, {
    readState: () => JSON.parse(readFileSync(statePath, 'utf8')) as ProofState,
    writeState: (s) => writeFileSync(statePath, JSON.stringify(s), { mode: 0o600 }),
    deleteState: () => rmSync(statePath, { force: true }),
  });
  console.log(out);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err: unknown) => {
    console.error(`FAIL ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
}
