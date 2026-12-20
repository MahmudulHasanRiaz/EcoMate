import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { Client } from 'pg';

/**
 * Disposable real-PostgreSQL harness for platform-api golden tests
 * (PLATFORM-INFRA-DESIGN §8, PLAN-v3 §5, DEC-22). Per-app copy of the
 * backend harness (design §1/§8: copy, not shared package), adapted to
 * the platform role split.
 * No mocks: equivalence/isolation only count against a real server.
 *
 * Modes, in priority order:
 *  1. GOLDEN_DATABASE_URL set -> use it as the bootstrap/admin connection
 *     (must be able to CREATE ROLE / CREATE DATABASE; e.g. CI postgres
 *     service superuser). A scratch database + owner/app roles are created
 *     inside it and the scratch DB is dropped on stop(). Roles are left
 *     behind (they may pre-exist; dropping shared roles is not ours to do).
 *  2. DATABASE_URL set AND GOLDEN_ALLOW_DATABASE_URL=1 -> same as (1).
 *     The extra flag is deliberate: a stray production DATABASE_URL in a
 *     developer shell must never be picked up by a test that creates
 *     roles/databases. Never point either variable at staging/production.
 *  3. Otherwise boot embedded PostgreSQL binaries on a random port with a
 *     tmp datadir, removed on stop(). Binaries: GOLDEN_PG_BIN_DIR, else
 *     ~/workspace/ecomate-review/pg/dist/bin, else initdb on PATH.
 *     PostgreSQL refuses to run as root; when uid=0 (this VM) initdb and
 *     postgres are re-executed as nobody:nogroup via setpriv.
 *
 * Role split created in both modes (design §7 end state, proven here
 * even while live runtime is still superuser during coexistence):
 *  - bootstrap superuser: setup only, never used by queries under test
 *  - platform_owner:  LOGIN NOSUPERUSER NOBYPASSRLS, owns scratch DB/tables
 *  - platform_app:    LOGIN NOSUPERUSER NOBYPASSRLS, runtime DML only
 *  - platform_public: LOGIN NOSUPERUSER NOBYPASSRLS, pre-auth capture
 *    identity (INSERT-only grants are applied by platform-p1-schema.sql)
 */

export interface GoldenDb {
  mode: 'embedded' | 'external';
  /** Bootstrap/admin connection (setup/posture checks only). */
  adminUrl: string;
  /** Table-owner connection (DDL + FORCE-RLS proof). */
  ownerUrl: string;
  /** Runtime connection under test (platform_app). */
  appUrl: string;
  /** Pre-auth public-capture connection (platform_public). */
  publicUrl: string;
  /** e.g. "PostgreSQL 17.4 ..." from SELECT version(). */
  serverVersion: string;
  stop(): Promise<void>;
}

const OWNER = 'platform_owner';
const APP = 'platform_app';
const PUBLIC = 'platform_public';
// Disposable scratch credentials; embedded mode uses trust auth anyway.
const OWNER_PW = 'golden_owner_pw';
const APP_PW = 'golden_app_pw';
const PUBLIC_PW = 'golden_public_pw';

function urlWith(base: string, user: string, password: string, database: string): string {
  const u = new URL(base);
  u.username = user;
  u.password = password;
  u.pathname = `/${database}`;
  return u.toString();
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address() as net.AddressInfo;
      srv.close(() => resolve(addr.port));
    });
  });
}

function findPgBinDir(): string {
  const candidates = [
    process.env.GOLDEN_PG_BIN_DIR,
    path.join(os.homedir(), 'workspace/ecomate-review/pg/dist/bin'),
  ].filter((c): c is string => !!c);
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'initdb')) && fs.existsSync(path.join(dir, 'postgres'))) {
      return dir;
    }
  }
  const onPath = spawnSync('which', ['initdb'], { encoding: 'utf8' });
  if (onPath.status === 0 && onPath.stdout.trim()) return path.dirname(onPath.stdout.trim());
  throw new Error(
    'Embedded PostgreSQL binaries not found. Set GOLDEN_PG_BIN_DIR to a dir ' +
      'containing initdb+postgres, install PostgreSQL, or set GOLDEN_DATABASE_URL ' +
      'to a disposable CI database.',
  );
}

interface RunAs {
  uid: number;
  gid: number;
}

/** Wrap a command to drop root -> runAs when uid=0 (postgres refuses root). */
function asPgUser(bin: string, args: string[], runAs?: RunAs): { cmd: string; args: string[] } {
  if (runAs) {
    return {
      cmd: 'setpriv',
      args: [
        `--reuid=${runAs.uid}`,
        `--regid=${runAs.gid}`,
        '--clear-groups',
        bin,
        ...args,
      ],
    };
  }
  return { cmd: bin, args };
}

function canExecuteAs(runAs: RunAs, bin: string): boolean {
  const probe = spawnSync(
    'setpriv',
    [
      `--reuid=${runAs.uid}`,
      `--regid=${runAs.gid}`,
      '--clear-groups',
      'test',
      '-x',
      bin,
    ],
    { encoding: 'utf8' },
  );
  return probe.status === 0;
}

async function waitReady(url: string, proc: ChildProcess, stderr: () => string): Promise<void> {
  const deadline = Date.now() + 30_000;
  let lastErr: Error | undefined;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      throw new Error(`postgres exited early (code ${proc.exitCode}):\n${stderr()}`);
    }
    const client = new Client({ connectionString: url, connectionTimeoutMillis: 2_000 });
    try {
      await client.connect();
      await client.query('SELECT 1');
      await client.end();
      return;
    } catch (err) {
      lastErr = err as Error;
      await client.end().catch(() => undefined);
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  throw new Error(`postgres did not become ready in 30s: ${lastErr?.message}\n${stderr()}`);
}

/** Create owner/app/public roles + scratch DB owned by platform_owner. */
async function provision(adminUrl: string, scratchDb: string): Promise<void> {
  const admin = new Client({ connectionString: adminUrl });
  await admin.connect();
  try {
    for (const [role, pw] of [
      [OWNER, OWNER_PW],
      [APP, APP_PW],
      [PUBLIC, PUBLIC_PW],
    ] as const) {
      const exists = await admin.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [role]);
      if (exists.rowCount === 0) {
        await admin.query(
          `CREATE ROLE ${role} LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD '${pw}'`,
        );
      } else {
        // Normalise posture/password so a pre-existing role cannot silently
        // weaken the proof (e.g. BYPASSRLS left over from another harness).
        await admin.query(
          `ALTER ROLE ${role} LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD '${pw}'`,
        );
      }
    }
    await admin.query(`CREATE DATABASE "${scratchDb}" OWNER ${OWNER}`);
  } finally {
    await admin.end();
  }
}

async function serverVersion(url: string): Promise<string> {
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    const r = await client.query<{ version: string }>('SELECT version() AS version');
    return r.rows[0].version;
  } finally {
    await client.end();
  }
}

async function bootExternal(adminBaseUrl: string): Promise<GoldenDb> {
  const scratchDb = `golden_${randomBytes(6).toString('hex')}`;
  await provision(adminBaseUrl, scratchDb);
  const ownerUrl = urlWith(adminBaseUrl, OWNER, OWNER_PW, scratchDb);
  const appUrl = urlWith(adminBaseUrl, APP, APP_PW, scratchDb);
  const publicUrl = urlWith(adminBaseUrl, PUBLIC, PUBLIC_PW, scratchDb);
  return {
    mode: 'external',
    adminUrl: adminBaseUrl,
    ownerUrl,
    appUrl,
    publicUrl,
    serverVersion: await serverVersion(ownerUrl),
    async stop() {
      const admin = new Client({ connectionString: adminBaseUrl });
      await admin.connect();
      try {
        await admin.query(
          'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
          [scratchDb],
        );
        await admin.query(`DROP DATABASE IF EXISTS "${scratchDb}"`);
      } finally {
        await admin.end();
      }
    },
  };
}

function chownRecursive(target: string, uid: number, gid: number): void {
  fs.lchownSync(target, uid, gid);
  if (fs.lstatSync(target).isDirectory()) {
    for (const entry of fs.readdirSync(target)) {
      chownRecursive(path.join(target, entry), uid, gid);
    }
  }
}

/**
 * cpSync applies the process umask (027 in this VM), stripping other-read/
 * execute; the dropped-privilege postgres user then cannot load its own
 * shared libraries ($ORIGIN/../lib). Restore a+rX on the staged tree.
 */
function chmodReadableRecursive(target: string): void {
  const st = fs.lstatSync(target);
  if (st.isSymbolicLink()) return;
  fs.chmodSync(target, st.isDirectory() || st.mode & 0o111 ? 0o755 : 0o644);
  if (st.isDirectory()) {
    for (const entry of fs.readdirSync(target)) {
      chmodReadableRecursive(path.join(target, entry));
    }
  }
}

/**
 * cpSync rewrites relative symlinks as absolute ones pointing back at the
 * source tree (which the dropped-privilege user cannot traverse). Rewrite
 * staged symlinks that target the source dist to relative links inside
 * the staged tree.
 */
function fixStagedSymlinks(stagedRoot: string, sourceRoot: string, dir = stagedRoot): void {
  for (const entry of fs.readdirSync(dir)) {
    const full = path.join(dir, entry);
    const st = fs.lstatSync(full);
    if (st.isDirectory()) {
      fixStagedSymlinks(stagedRoot, sourceRoot, full);
    } else if (st.isSymbolicLink()) {
      const target = fs.readlinkSync(full);
      if (path.isAbsolute(target) && target.startsWith(sourceRoot + path.sep)) {
        const stagedTarget = path.join(stagedRoot, path.relative(sourceRoot, target));
        fs.unlinkSync(full);
        fs.symlinkSync(path.relative(dir, stagedTarget), full);
      }
    }
  }
}

async function bootEmbedded(): Promise<GoldenDb> {
  let binDir = findPgBinDir();
  const port = await freePort();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ecomate-platform-golden-pg-'));
  const cleanupEarly = () => fs.rmSync(tmpRoot, { recursive: true, force: true });
  const bootUid = typeof process.getuid === 'function' ? process.getuid() : -1;
  let runAs: RunAs | undefined;
  if (bootUid === 0) {
    // PostgreSQL refuses root: drop privileges via setpriv. Prefer nobody;
    // if nobody cannot traverse to the binaries (e.g. /home/<user> 0750),
    // drop to the binary owner's uid with nogroup; if that also fails,
    // stage a copy of the dist tree (bin+lib+share layout preserved)
    // inside the tmp root and run it as nobody.
    const initdbPath = path.join(binDir, 'initdb');
    const ownerUid = fs.statSync(initdbPath).uid;
    const candidates: RunAs[] = [
      { uid: 65534, gid: 65534 },
      ...(ownerUid !== 0 && ownerUid !== 65534
        ? [{ uid: ownerUid, gid: 65534 }]
        : []),
    ];
    runAs = candidates.find((c) => canExecuteAs(c, initdbPath));
    if (!runAs) {
      try {
        const staged = path.join(tmpRoot, 'pg-dist');
        fs.cpSync(path.dirname(binDir), staged, { recursive: true });
        fixStagedSymlinks(staged, path.dirname(binDir));
        chmodReadableRecursive(staged);
        chownRecursive(staged, 65534, 65534);
        binDir = path.join(staged, 'bin');
        runAs = { uid: 65534, gid: 65534 };
      } catch (err) {
        cleanupEarly();
        throw err;
      }
    }
  }
  const dataDir = path.join(tmpRoot, 'data');
  const socketDir = path.join(tmpRoot, 'sock');
  fs.mkdirSync(socketDir);
  if (runAs) {
    // Datadir must be owned by the user postgres will run as.
    fs.chownSync(tmpRoot, runAs.uid, runAs.gid);
    fs.chownSync(socketDir, runAs.uid, runAs.gid);
  }
  const libDir = path.join(path.dirname(binDir), 'lib');
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: tmpRoot,
    ...(fs.existsSync(libDir)
      ? { LD_LIBRARY_PATH: [libDir, process.env.LD_LIBRARY_PATH].filter(Boolean).join(':') }
      : {}),
  };

  const cleanup = () => fs.rmSync(tmpRoot, { recursive: true, force: true });

  const init = asPgUser(path.join(binDir, 'initdb'), [
    '-D', dataDir,
    '-U', 'postgres',
    '--auth=trust',
    '--no-instructions',
    '-E', 'UTF8',
    '--locale=C',
  ], runAs);
  const initRes = spawnSync(init.cmd, init.args, { env, encoding: 'utf8', timeout: 60_000 });
  if (initRes.status !== 0) {
    cleanup();
    throw new Error(
      `initdb failed (status ${initRes.status}):\n${initRes.stdout}\n${initRes.stderr}`,
    );
  }

  const pg = asPgUser(path.join(binDir, 'postgres'), [
    '-D', dataDir,
    '-p', String(port),
    '-h', '127.0.0.1',
    '-k', socketDir,
    '-c', 'fsync=off', // disposable scratch DB; speed over durability
    '-c', 'autovacuum=off',
  ], runAs);
  const proc = spawn(pg.cmd, pg.args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stderrBuf = '';
  proc.stderr?.on('data', (d: Buffer) => {
    stderrBuf = (stderrBuf + d.toString()).slice(-8_000);
  });
  proc.stdout?.on('data', () => undefined);

  const adminUrl = `postgresql://postgres@127.0.0.1:${port}/postgres`;
  try {
    await waitReady(adminUrl, proc, () => stderrBuf);
    const scratchDb = 'golden_test';
    await provision(adminUrl, scratchDb);
    const ownerUrl = `postgresql://${OWNER}:${OWNER_PW}@127.0.0.1:${port}/${scratchDb}`;
    const appUrl = `postgresql://${APP}:${APP_PW}@127.0.0.1:${port}/${scratchDb}`;
    const publicUrl = `postgresql://${PUBLIC}:${PUBLIC_PW}@127.0.0.1:${port}/${scratchDb}`;
    return {
      mode: 'embedded',
      adminUrl,
      ownerUrl,
      appUrl,
      publicUrl,
      serverVersion: await serverVersion(ownerUrl),
      async stop() {
        if (proc.exitCode === null) {
          proc.kill('SIGINT'); // fast shutdown
          await Promise.race([
            new Promise((r) => proc.once('exit', r)),
            new Promise((r) => setTimeout(r, 10_000)),
          ]);
          if (proc.exitCode === null) proc.kill('SIGKILL');
        }
        cleanup();
      },
    };
  } catch (err) {
    if (proc.exitCode === null) proc.kill('SIGKILL');
    cleanup();
    throw err;
  }
}

export async function bootGoldenDb(): Promise<GoldenDb> {
  if (process.env.GOLDEN_DATABASE_URL) return bootExternal(process.env.GOLDEN_DATABASE_URL);
  if (process.env.DATABASE_URL && process.env.GOLDEN_ALLOW_DATABASE_URL === '1') {
    return bootExternal(process.env.DATABASE_URL);
  }
  return bootEmbedded();
}
