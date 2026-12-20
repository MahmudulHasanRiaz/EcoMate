'use strict';
/*
 * Auth adapter session-preservation phase orchestrator (packet 37 F
 * harness: apps/auth-service/proof/staging-session-preservation.ts,
 * runbook: apps/auth-service/docs/STAGING-SESSION-PRESERVATION-RUNBOOK.md).
 *
 * Runs on the OPERATOR shell (GitHub Actions runner / Mac / VM), NOT
 * inside the auth container:
 *  - the runner image carries no proof/ dir and no tsconfig for it
 *    (apps/auth-service/Dockerfile copies dist/ + prisma/ only);
 *  - internal http://127.0.0.1:4200 is refused by Better Auth
 *    (dynamic baseURL allowedHosts + trustedOrigins name only the
 *    public hosts; useSecureCookies=true mints __Secure- cookies),
 *    and http://auth:4200 is refused by the harness (https only,
 *    http solely for localhost);
 *  - state/evidence in container /tmp dies with the container on
 *    every env-flip restart, orphaning the live-cookie state file.
 * So: one operator process owns the whole sequence, state dir 0700
 * on operator disk, harness talks to the public staging host
 * https://auth.staging.em.commercians.com (Caddy -> staging-auth:4200),
 * env flips go through scripts/portainer-deploy.mjs --env-file
 * (auth-adapter-on-env.txt / auth-all-off-env.txt; AUTH_DRIZZLE_*
 * exists only on the auth service, so only auth restarts), and the
 * boot attestation line is captured from the Portainer Docker logs
 * proxy for the CURRENT ecomate-staging_auth container (exec cannot
 * read the service's own stdout; there is no log file in-container).
 *
 * Usage:
 *   AUTH_ADAPTER_PHASE_CONFIRM=auth-adapter-staging \
 *   PORTAINER_URL=... PORTAINER_API_KEY=... PORTAINER_STACK_ID=... \
 *   PORTAINER_ENDPOINT_ID=... PORTAINER_STACK_NAME=ecomate-staging \
 *   AUTH_PROOF_PASSWORD='<secret store>' \
 *   node scripts/shadow-replay/auth-adapter-phase.js all
 *   node scripts/shadow-replay/auth-adapter-phase.js phase <phase>
 *   node scripts/shadow-replay/auth-adapter-phase.js capture-boot
 *   node scripts/shadow-replay/auth-adapter-phase.js check
 *   node scripts/shadow-replay/auth-adapter-phase.js self-test
 *
 * Env:
 *   AUTH_PROOF_EMAIL     proof account (default from
 *                        auth-proof-account.js); account must already
 *                        exist (create via that script inside auth).
 *   AUTH_PROOF_PASSWORD  required for all/phase (except preflight/
 *                        cleanup); passed to the harness child env
 *                        only, never printed, never in argv.
 *   AUTH_STAGING_BASE_URL  default https://auth.staging.em.commercians.com
 *   AUTH_ADAPTER_STATE_DIR default $HOME/.p40f-auth-proof (0700)
 *   AUTH_ADAPTER_CLEANUP_ON_FAIL=1  on failure, after rollback flip,
 *                        run harness cleanup so no live proof session
 *                        is orphaned on an ephemeral runner (state is
 *                        deleted by cleanup; evidence JSONL remains).
 *   AUTH_ADAPTER_ALLOW_NPX_TSX=1  allow `npx -y tsx@4.23.15` when tsx
 *                        is not installed in the checkout.
 *   AUTH_ADAPTER_WAIT_MS boot/health poll budget per flip (default 600000)
 *
 * WARNING: pushing any file under scripts/shadow-replay/ to staging
 * triggers shadow-replay.yml with its DEFAULT script/env
 * (platform-verify-on.js + platform-all-on-env.txt). Do not push this
 * file alone; land it together with a workflow change that makes the
 * push trigger safe / adds this as a dispatch-only job.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const REPO = path.resolve(__dirname, '..', '..');
const HARNESS = path.join(
  REPO, 'apps/auth-service/proof/staging-session-preservation.ts',
);
const ON_ENV = path.join(__dirname, 'auth-adapter-on-env.txt');
const OFF_ENV = path.join(__dirname, 'auth-all-off-env.txt');
const DEPLOY = path.join(REPO, 'scripts/portainer-deploy.mjs');
const CONFIRM = 'auth-adapter-staging';
const KNOWN_CLOSURES = [
  'auth.adapter', 'auth.social-handoff', 'auth.impersonation-handoff',
  'auth.login-lockout', 'auth.direct-reads', 'auth.internal-writes',
  'auth.org-limits',
];
const PHASE_ADAPTER = {
  'baseline-prisma': 'prisma',
  'verify-drizzle': 'drizzle',
  'verify-rollback': 'prisma',
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (m) => console.log(`EVIDENCE auth-adapter ${m}`);
function fail(m) { throw new Error(m); }

function baseUrl() {
  const raw = process.env.AUTH_STAGING_BASE_URL ||
    'https://auth.staging.em.commercians.com';
  const url = new URL(raw);
  if (url.protocol !== 'https:' || url.pathname !== '/' ||
      url.search || url.hash || url.username || url.password) {
    fail(`AUTH_STAGING_BASE_URL must be an https origin, got ${raw}`);
  }
  if (/(^|[.-])(prod(uction)?\d*|prd\d*)([.-]|$)/i.test(url.hostname)) {
    fail(`host ${url.hostname} looks like production; staging only`);
  }
  return url;
}

function stateDir() {
  return process.env.AUTH_ADAPTER_STATE_DIR ||
    path.join(os.homedir(), '.p40f-auth-proof');
}

function ensurePrivateDir(dir) {
  if (fs.existsSync(dir)) {
    const st = fs.lstatSync(dir);
    if (!st.isDirectory() || st.isSymbolicLink()) {
      fail(`state dir ${dir} is not a real directory`);
    }
    if ((st.mode & 0o077) !== 0) {
      fail(`state dir ${dir} mode ${(st.mode & 0o777).toString(8)} ` +
        'is group/world-accessible; chmod 700 it first');
    }
  } else {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
  }
  return {
    state: path.join(dir, 'state.json'),
    evidence: path.join(dir, 'evidence.jsonl'),
  };
}

/* ---------- Portainer: container lookup + boot log capture ---------- */

function portainerEnv() {
  const req = ['PORTAINER_URL', 'PORTAINER_API_KEY', 'PORTAINER_ENDPOINT_ID'];
  const missing = req.filter((n) => !process.env[n]);
  if (missing.length) fail(`missing env: ${missing.join(', ')}`);
  if (process.env.PORTAINER_TLS_INSECURE === '1') {
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
  }
  return {
    base: process.env.PORTAINER_URL.replace(/\/$/, ''),
    key: process.env.PORTAINER_API_KEY,
    endpoint: process.env.PORTAINER_ENDPOINT_ID,
    stack: process.env.PORTAINER_STACK_NAME || 'ecomate-staging',
  };
}

async function portainerGet(p, urlPath) {
  const res = await fetch(`${p.base}${urlPath}`, {
    headers: { 'X-API-Key': p.key },
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) {
    fail(`Portainer GET ${urlPath.split('?')[0]} HTTP ${res.status}`);
  }
  return res;
}

async function authContainerId(p) {
  const filters = encodeURIComponent(JSON.stringify({
    label: [`com.docker.swarm.service.name=${p.stack}_auth`],
  }));
  const list = await (await portainerGet(
    p, `/api/endpoints/${p.endpoint}/docker/containers/json?filters=${filters}`,
  )).json();
  const hit = (list || []).find((c) =>
    c.Labels?.['com.docker.swarm.service.name'] === `${p.stack}_auth` &&
    c.State === 'running');
  return hit ? hit.Id : null;
}

// Docker log stream is multiplexed (8-byte frame headers) when the
// container has no TTY; plain text otherwise. Same shape as
// scripts/portainer-exec.mjs demux().
function demux(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  if (buf.length < 8 || buf[0] > 2) return buf.toString('utf8');
  let out = '';
  let off = 0;
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off + 4);
    if (buf[off] > 2 || off + 8 + len > buf.length) break;
    out += buf.subarray(off + 8, off + 8 + len).toString('utf8');
    off += 8 + len;
  }
  return off === 0 ? buf.toString('utf8') : out;
}

// Last full auth.database.adapter logger line in a log dump, verbatim
// (the harness re-validates exact keys/closures/freshness; this is an
// early, operator-readable check only). Returns {line, parsed} | null.
function extractBootLine(logText) {
  const lines = String(logText).split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line.includes('"auth.database.adapter"')) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && parsed.msg === 'auth.database.adapter') {
        return { line, parsed };
      }
    } catch { /* not the JSON logger line; keep scanning */ }
  }
  return null;
}

function bootMatches(parsed, adapter) {
  if (!parsed || parsed.adapter !== adapter) return false;
  if (parsed.service !== 'auth-service' || parsed.level !== 'info') {
    return false;
  }
  const closures = parsed.closures || {};
  if (Object.keys(closures).sort().join() !== [...KNOWN_CLOSURES].sort().join()) {
    return false;
  }
  return KNOWN_CLOSURES.every((name) =>
    closures[name] === (name === 'auth.adapter' && adapter === 'drizzle'));
}

async function fetchBootLine(p) {
  const cid = await authContainerId(p);
  if (!cid) return null;
  const res = await portainerGet(
    p,
    `/api/endpoints/${p.endpoint}/docker/containers/${cid}/logs` +
      '?stdout=1&stderr=1&tail=1000&timestamps=0',
  );
  const text = demux(Buffer.from(await res.arrayBuffer()));
  const found = extractBootLine(text);
  return found ? { ...found, container: cid.slice(0, 12) } : null;
}

async function waitHealth(url, deadline) {
  let last = 'no response';
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${url.origin}/health`, {
        signal: AbortSignal.timeout(10_000),
      });
      const body = await res.json().catch(() => null);
      if (res.status === 200 && body?.status === 'ok' && body?.db === 'ok') {
        return;
      }
      last = `HTTP ${res.status} db=${body?.db}`;
    } catch (e) { last = e.name; }
    await sleep(5_000);
  }
  fail(`staging auth /health not ok/ok before deadline (${last})`);
}

// Poll until the CURRENT auth container attests `adapter` with a boot
// ts strictly after `afterTs` (proves the flip restart really landed;
// an env-only redeploy with unchanged spec does not restart, and
// portainer-deploy does not verify env-only rollouts), then /health.
async function waitBoot(p, url, adapter, afterTs, earlyStaleMs = 0) {
  const waitMs = Number(process.env.AUTH_ADAPTER_WAIT_MS || 600_000);
  const deadline = Date.now() + waitMs;
  let last = 'no boot line yet';
  let seenKey = null;
  let seenSince = 0;
  while (Date.now() < deadline) {
    try {
      const boot = await fetchBootLine(p);
      if (boot) {
        const key = `${boot.container}:${boot.parsed.ts}:${boot.parsed.adapter}`;
        if (key !== seenKey) { seenKey = key; seenSince = Date.now(); }
        else if (earlyStaleMs && Date.now() - seenSince > earlyStaleMs &&
                 !(bootMatches(boot.parsed, adapter) &&
                   (!afterTs || Date.parse(boot.parsed.ts) > afterTs) &&
                   Date.now() - Date.parse(boot.parsed.ts) <= 23 * 3600_000)) {
          // Same container/boot for minutes: spec was unchanged, so
          // no restart is coming. Fail early (caller may cycle env).
          fail(`boot stale/no restart: adapter=${boot.parsed.adapter} ` +
            `ts=${boot.parsed.ts} unchanged in container ${boot.container}`);
        }
        const ts = Date.parse(boot.parsed.ts);
        if (!bootMatches(boot.parsed, adapter)) {
          last = `adapter=${boot.parsed.adapter} closures mismatch`;
        } else if (!Number.isFinite(ts)) {
          last = 'boot ts unparseable';
        } else if (afterTs && ts <= afterTs) {
          last = `boot ts ${boot.parsed.ts} not after previous phase`;
        } else if (Date.now() - ts > 23 * 3600_000) {
          last = `boot ts ${boot.parsed.ts} stale (>23h)`;
        } else {
          await waitHealth(url, deadline);
          log(`boot adapter=${adapter} ts=${boot.parsed.ts} ` +
            `container=${boot.container} health=ok`);
          return boot;
        }
      }
    } catch (e) { last = e.message; }
    await sleep(10_000);
  }
  fail(`auth boot line for adapter=${adapter} not seen (${last}); ` +
    'check Portainer auth service logs / rollout');
}

/* ---------- env flip + harness spawn ---------- */

function flipEnv(envFile, label) {
  if (!process.env.PORTAINER_STACK_ID) fail('missing env: PORTAINER_STACK_ID');
  log(`flip ${label} via portainer-deploy --env-file ${path.basename(envFile)}`);
  const r = spawnSync(
    process.execPath,
    [DEPLOY, '--env-file', envFile],
    { cwd: REPO, env: process.env, stdio: 'inherit' },
  );
  if (r.status !== 0) fail(`portainer-deploy ${label} exited ${r.status}`);
}

function harnessCommand() {
  const candidates = [
    path.join(REPO, 'node_modules/tsx'),
    path.join(REPO, 'apps/auth-service/node_modules/tsx'),
  ];
  if (candidates.some((c) => fs.existsSync(c))) {
    return { cmd: process.execPath, pre: ['--import', 'tsx', HARNESS] };
  }
  if (process.env.AUTH_ADAPTER_ALLOW_NPX_TSX === '1') {
    return { cmd: 'npx', pre: ['-y', 'tsx@4.23.15', HARNESS] };
  }
  fail('tsx not installed in checkout; run npm install (auth-service ' +
    'devDependency) or set AUTH_ADAPTER_ALLOW_NPX_TSX=1');
}

function runHarnessPhase(phase, { url, paths, bootLine, expectAdapter }) {
  const email = process.env.AUTH_PROOF_EMAIL ||
    'auth-proof@staging.ecomate.local';
  const password = process.env.AUTH_PROOF_PASSWORD;
  if (phase !== 'preflight' && phase !== 'cleanup' && !password) {
    fail('AUTH_PROOF_PASSWORD required (dedicated staging proof account)');
  }
  const { cmd, pre } = harnessCommand();
  const env = {
    ...process.env,
    AUTH_STAGING_PROOF_CONFIRM: 'staging-session-preservation',
    AUTH_STAGING_BASE_URL: url.origin,
    AUTH_STAGING_ALLOWED_HOST: url.host,
    AUTH_STAGING_PROOF_STATE: paths.state,
    AUTH_STAGING_PROOF_EVIDENCE: paths.evidence,
    AUTH_STAGING_PROOF_EMAIL: email,
    // Password travels in child env only: never argv, never printed.
    ...(password ? { AUTH_STAGING_PROOF_PASSWORD: password } : {}),
    ...(bootLine ? { AUTH_STAGING_ADAPTER_LOG_LINE: bootLine } : {}),
    ...(expectAdapter ? { AUTH_STAGING_EXPECT_ADAPTER: expectAdapter } : {}),
  };
  delete env.PORTAINER_API_KEY;
  log(`phase ${phase} host=${url.host}`);
  const r = spawnSync(cmd, [...pre, phase], {
    cwd: path.join(REPO, 'apps/auth-service'), env, stdio: 'inherit',
  });
  if (r.status !== 0) fail(`harness phase ${phase} exited ${r.status}`);
}

/* ---------- modes ---------- */

async function modeAll() {
  const url = baseUrl();
  const p = portainerEnv();
  const paths = ensurePrivateDir(stateDir());
  if (fs.existsSync(paths.state)) {
    fail(`leftover state ${paths.state}; finish/cleanup that sequence ` +
      'first, never delete it manually while its session may live');
  }
  if (fs.existsSync(paths.evidence) &&
      fs.statSync(paths.evidence).size > 0) {
    fail(`evidence ${paths.evidence} not empty; use a fresh ` +
      'AUTH_ADAPTER_STATE_DIR so the packet is one sequence');
  }
  let adapterOn = false;
  let bootTs = null;
  try {
    // Known starting point: all closures OFF. If auth already runs
    // that spec the redeploy is a no-op and the boot may be stale
    // (>23h fails harness freshness): cycle ON->OFF to force fresh
    // restarts. No session is minted before baseline, so the brief
    // ON window proves nothing and risks no proof state.
    flipEnv(OFF_ENV, 'all-off (baseline)');
    let boot;
    try {
      boot = await waitBoot(p, url, 'prisma', null, 180_000);
    } catch (e) {
      if (!/stale|not seen/.test(e.message)) throw e;
      log('baseline boot stale/absent; cycling adapter on->off to force restart');
      flipEnv(ON_ENV, 'adapter-on (restart cycle)');
      adapterOn = true;
      const onBoot = await waitBoot(p, url, 'drizzle', null);
      flipEnv(OFF_ENV, 'all-off (baseline, after cycle)');
      adapterOn = false;
      boot = await waitBoot(p, url, 'prisma', Date.parse(onBoot.parsed.ts));
    }
    runHarnessPhase('preflight', { url, paths, bootLine: boot.line, expectAdapter: 'prisma' });
    runHarnessPhase('baseline-prisma', { url, paths, bootLine: boot.line });
    bootTs = Date.parse(boot.parsed.ts);

    flipEnv(ON_ENV, 'adapter-on');
    adapterOn = true;
    boot = await waitBoot(p, url, 'drizzle', bootTs);
    runHarnessPhase('preflight', { url, paths, bootLine: boot.line, expectAdapter: 'drizzle' });
    runHarnessPhase('verify-drizzle', { url, paths, bootLine: boot.line });
    bootTs = Date.parse(boot.parsed.ts);

    flipEnv(OFF_ENV, 'all-off (rollback)');
    adapterOn = false;
    boot = await waitBoot(p, url, 'prisma', bootTs);
    runHarnessPhase('preflight', { url, paths, bootLine: boot.line, expectAdapter: 'prisma' });
    runHarnessPhase('verify-rollback', { url, paths, bootLine: boot.line });
    runHarnessPhase('cleanup', { url, paths });

    if (fs.existsSync(paths.state)) {
      fail('cleanup PASS but state file still exists; investigate');
    }
    log('sequence PASS: 7 phases, state deleted, adapter rolled back OFF');
  } catch (e) {
    console.error(`EVIDENCE FAIL auth-adapter ${e.message}`);
    if (adapterOn) {
      try {
        flipEnv(OFF_ENV, 'all-off (failure rollback)');
        await waitBoot(p, url, 'prisma', bootTs);
        adapterOn = false;
        log('failure rollback done: adapter OFF, auth healthy');
      } catch (rb) {
        console.error(`EVIDENCE FAIL rollback flip: ${rb.message} — ` +
          'MANUAL: set AUTH_DRIZZLE_* empty in staging stack env + redeploy');
      }
    }
    if (process.env.AUTH_ADAPTER_CLEANUP_ON_FAIL === '1' &&
        fs.existsSync(paths.state)) {
      try {
        runHarnessPhase('cleanup', { url, paths });
        log('cleanup-on-fail done: proof session revoked, state deleted');
      } catch (ce) {
        console.error(`EVIDENCE FAIL cleanup-on-fail: ${ce.message} — ` +
          'revoke proof account sessions via internal ops');
      }
    } else if (fs.existsSync(paths.state)) {
      console.error('EVIDENCE state kept at ' + paths.state +
        ' (live cookie, 0600): finish/cleanup it, do not delete manually');
    }
    printEvidence(paths);
    process.exit(1);
  }
  printEvidence(paths);
}

function printEvidence(paths) {
  if (fs.existsSync(paths.evidence)) {
    log('evidence.jsonl (redacted by harness design):');
    process.stdout.write(fs.readFileSync(paths.evidence, 'utf8'));
  }
}

async function modePhase(phase) {
  const url = baseUrl();
  const paths = ensurePrivateDir(stateDir());
  if (phase === 'cleanup') {
    runHarnessPhase('cleanup', { url, paths });
    printEvidence(paths);
    return;
  }
  const expect = phase === 'preflight'
    ? process.env.AUTH_STAGING_EXPECT_ADAPTER
    : PHASE_ADAPTER[phase];
  if (expect !== 'prisma' && expect !== 'drizzle') {
    fail('preflight needs AUTH_STAGING_EXPECT_ADAPTER=prisma|drizzle');
  }
  const p = portainerEnv();
  const boot = await waitBoot(p, url, expect, null, 180_000);
  runHarnessPhase(phase, {
    url, paths, bootLine: boot.line,
    expectAdapter: phase === 'preflight' ? expect : undefined,
  });
  printEvidence(paths);
}

async function modeCaptureBoot() {
  const p = portainerEnv();
  const boot = await fetchBootLine(p);
  if (!boot) fail('no auth.database.adapter boot line in current auth container logs');
  // Boot line carries no secret; printing it is the point of this mode.
  console.log(boot.line);
  log(`container=${boot.container} adapter=${boot.parsed.adapter} ts=${boot.parsed.ts}`);
}

function modeCheck() {
  const url = baseUrl();
  const dir = stateDir();
  const checks = {
    host: url.host,
    stateDir: dir,
    stateDirExists: fs.existsSync(dir),
    leftoverState: fs.existsSync(path.join(dir, 'state.json')),
    harness: fs.existsSync(HARNESS),
    onEnv: fs.existsSync(ON_ENV),
    offEnv: fs.existsSync(OFF_ENV),
    portainerEnv: ['PORTAINER_URL', 'PORTAINER_API_KEY',
      'PORTAINER_STACK_ID', 'PORTAINER_ENDPOINT_ID']
      .every((n) => !!process.env[n]),
    proofPasswordSet: !!process.env.AUTH_PROOF_PASSWORD,
    proofEmail: process.env.AUTH_PROOF_EMAIL ||
      'auth-proof@staging.ecomate.local',
  };
  log('check ' + JSON.stringify(checks));
}

function selfTest() {
  const closures = Object.fromEntries(
    KNOWN_CLOSURES.map((n) => [n, n === 'auth.adapter']));
  const line = JSON.stringify({
    ts: '2026-12-20T00:00:00.000Z', level: 'info',
    service: 'auth-service', msg: 'auth.database.adapter',
    adapter: 'drizzle', closures,
  });
  const frame = Buffer.alloc(8);
  frame[0] = 1;
  frame.writeUInt32BE(Buffer.byteLength(line) + 1, 4);
  const framed = Buffer.concat([frame, Buffer.from(line + '\n')]);
  const found = extractBootLine(demux(framed));
  if (!found || found.line !== line || !bootMatches(found.parsed, 'drizzle') ||
      bootMatches(found.parsed, 'prisma')) {
    fail('self-test boot-line parse/match failed');
  }
  if (extractBootLine('{"msg":"other"}\nplain text\n') !== null) {
    fail('self-test false positive');
  }
  log('self-test PASS (demux + boot-line extract + closure match; no network)');
}

async function main() {
  const mode = process.argv[2] || 'check';
  if (mode === 'self-test') return selfTest();
  if (mode === 'check') return modeCheck();
  if (process.env.AUTH_ADAPTER_PHASE_CONFIRM !== CONFIRM) {
    fail(`set AUTH_ADAPTER_PHASE_CONFIRM=${CONFIRM} to run ${mode} ` +
      '(staging env flips + session minting)');
  }
  if (mode === 'all') return modeAll();
  if (mode === 'capture-boot') return modeCaptureBoot();
  if (mode === 'phase') {
    const phase = process.argv[3];
    if (!['preflight', 'baseline-prisma', 'verify-drizzle',
      'verify-rollback', 'cleanup'].includes(phase)) {
      fail('usage: phase <preflight|baseline-prisma|verify-drizzle|verify-rollback|cleanup>');
    }
    return modePhase(phase);
  }
  fail('usage: auth-adapter-phase.js <all|phase <phase>|capture-boot|check|self-test>');
}

if (require.main === module) {
  main().catch((e) => {
    console.error(`EVIDENCE FAIL auth-adapter ${e.message}`);
    process.exit(1);
  });
}

module.exports = { demux, extractBootLine, bootMatches, KNOWN_CLOSURES };
