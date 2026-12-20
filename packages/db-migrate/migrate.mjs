#!/usr/bin/env node
// EcoMate db-migrate — plain-SQL migration runner (Prisma removal STEP 3).
//
// pg-only, no Prisma, no drizzle-kit, no tsx. Applies
// `<dir>/<migration-name>/migration.sql` files in lexical order (the same
// names/order `prisma migrate deploy` used, so existing history adopts by
// name) and records each applied migration in `_ecomate_migrations`.
//
// Safety model (see README.md in this package):
// - One dedicated client + `pg_advisory_lock` for the whole `up` run, so
//   concurrent starters serialise instead of racing DDL.
// - Each normal migration runs as BEGIN; <sql>; INSERT tracking; COMMIT —
//   DDL and its record are atomic. A failure rolls back, leaves NO failed
//   row (no P3009 equivalent), and the next boot simply retries.
// - A migration whose first line is `-- ecomate:no-transaction` runs
//   outside a transaction (for CREATE INDEX CONCURRENTLY etc.); its
//   tracking row is inserted only after success. Statements that cannot
//   run in a transaction are refused without that directive.
// - First run against a Prisma-managed DB adopts `_prisma_migrations`
//   history (read-only; the table is left untouched) after refusing
//   failed/partial rows and history that is missing from the repo.
// - Checksum drift on an already-applied migration is a hard failure.
//
// `pg` is imported dynamically in main() only, so the pure logic and the
// unit tests (fake client) run without pg installed. In the app images
// this file lives at /app/db-migrate/migrate.mjs and resolves `pg` from
// /app/node_modules, where both apps already ship it.

import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const RUNNER_ID = 'db-migrate/1';
export const NO_TRANSACTION_DIRECTIVE = '-- ecomate:no-transaction';

export const APP_DEFAULTS = {
  backend: { urlEnv: 'DATABASE_URL', dir: 'prisma/migrations' },
  'platform-api': { urlEnv: 'PLATFORM_DATABASE_URL', dir: 'prisma/migrations' },
  'auth-service': { urlEnv: 'AUTH_DB_URL', dir: 'prisma/migrations' },
};

const TRACKING_TABLE_DDL = `CREATE TABLE IF NOT EXISTS _ecomate_migrations (
  name text PRIMARY KEY,
  app text NOT NULL,
  checksum text NOT NULL,
  applied_at timestamptz NOT NULL DEFAULT now(),
  execution_ms integer,
  adopted boolean NOT NULL DEFAULT false,
  runner text NOT NULL
)`;

const INSERT_TRACKING_SQL =
  'INSERT INTO _ecomate_migrations (name, app, checksum, execution_ms, adopted, runner) VALUES ($1, $2, $3, $4, $5, $6)';

export function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

// Strip `--` line comments and /* */ block comments for keyword detection.
// Heuristic by design: it only decides the CONCURRENTLY guard, and a
// keyword inside a string literal would fail closed (ask for the
// directive), never silently run non-transactional DDL in a transaction.
export function stripSqlComments(sql) {
  return sql.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\n]*/g, ' ');
}

export function analyzeSql(sql) {
  const firstLine = sql.replace(/^\uFEFF/, '').split('\n', 1)[0].trim();
  const noTransaction = firstLine === NO_TRANSACTION_DIRECTIVE;
  const bare = stripSqlComments(sql);
  const hasConcurrently = /\bCONCURRENTLY\b/i.test(bare);
  const hasPsqlMetaCommand = /^\\[a-z]/im.test(sql);
  // A file wrapped in exactly one standalone BEGIN; ... COMMIT; pair
  // (backend 0002_rls_and_tenant_guards) would commit the runner's
  // transaction early and split DDL from its tracking row. Strip that one
  // outer pair and let the runner's transaction provide the atomicity.
  // Any other BEGIN;/COMMIT; shape is refused (see validateMigration).
  const beginCount = (sql.match(/^\s*BEGIN\s*;/gim) || []).length;
  const commitCount = (sql.match(/^\s*COMMIT\s*;/gim) || []).length;
  let transactionalSql = sql;
  let strippedOuterTransaction = false;
  if (!noTransaction && beginCount === 1 && commitCount === 1) {
    transactionalSql = sql
      .replace(/^\s*BEGIN\s*;[^\S\n]*\n?/im, '')
      .replace(/^\s*COMMIT\s*;[^\S\n]*\n?/im, '');
    strippedOuterTransaction = true;
  }
  return {
    noTransaction,
    hasConcurrently,
    hasPsqlMetaCommand,
    beginCount,
    commitCount,
    strippedOuterTransaction,
    transactionalSql,
  };
}

export function validateMigration(migration) {
  const a = migration.analysis;
  if (a.hasPsqlMetaCommand) {
    throw new Error(
      `${migration.name}: contains a psql meta-command (\\...); the runner sends plain SQL only`,
    );
  }
  if (a.hasConcurrently && !a.noTransaction) {
    throw new Error(
      `${migration.name}: uses CONCURRENTLY, which cannot run in a transaction; ` +
        `add "${NO_TRANSACTION_DIRECTIVE}" as the first line if that is intended`,
    );
  }
  if (!a.noTransaction && (a.beginCount > 0 || a.commitCount > 0) && !a.strippedOuterTransaction) {
    throw new Error(
      `${migration.name}: contains BEGIN;/COMMIT; that is not a single outer pair; ` +
        `remove explicit transaction control or mark it "${NO_TRANSACTION_DIRECTIVE}"`,
    );
  }
}

// Discover `<dir>/*/migration.sql`, lexical order = apply order.
// Non-directory entries (migration_lock.toml) and directories without a
// migration.sql are ignored; rollback.sql files are never run.
export async function discoverMigrations(dir) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (err) {
    throw new Error(`cannot read migrations directory ${dir}: ${err.message}`);
  }
  const names = entries
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort();
  const migrations = [];
  for (const name of names) {
    const file = path.join(dir, name, 'migration.sql');
    let bytes;
    try {
      bytes = await readFile(file);
    } catch {
      continue;
    }
    const sql = bytes.toString('utf8');
    migrations.push({
      name,
      path: file,
      sql,
      checksum: sha256Hex(bytes),
      analysis: analyzeSql(sql),
    });
  }
  if (migrations.length === 0) {
    throw new Error(`no migrations found under ${dir} (expected <name>/migration.sql)`);
  }
  return migrations;
}

export function parseArgs(argv) {
  const [command, ...rest] = argv;
  if (!['up', 'status', 'verify', 'resolve'].includes(command)) {
    throw new Error(
      'usage: migrate.mjs <up|status|verify|resolve> --app <backend|platform-api|auth-service> ' +
        '[--dir <migrations-dir>] [--url-env <ENV_NAME>] [--dry-run] ' +
        '[--applied <name> | --retry <name>]',
    );
  }
  const opts = { command, app: null, dir: null, urlEnv: null, dryRun: false, resolveMode: null, resolveName: null };
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    const value = () => {
      i += 1;
      if (i >= rest.length) throw new Error(`${arg} needs a value`);
      return rest[i];
    };
    if (arg === '--app') opts.app = value();
    else if (arg === '--dir') opts.dir = value();
    else if (arg === '--url-env') opts.urlEnv = value();
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--applied') { opts.resolveMode = 'applied'; opts.resolveName = value(); }
    else if (arg === '--retry') { opts.resolveMode = 'retry'; opts.resolveName = value(); }
    else throw new Error(`unknown argument: ${arg}`);
  }
  if (!opts.app || !APP_DEFAULTS[opts.app]) {
    throw new Error(`--app must be one of: ${Object.keys(APP_DEFAULTS).join(', ')}`);
  }
  if (command === 'resolve' && !opts.resolveMode) {
    throw new Error('resolve needs --applied <name> or --retry <name>');
  }
  if (command !== 'resolve' && opts.resolveMode) {
    throw new Error('--applied/--retry are only valid with the resolve command');
  }
  const defaults = APP_DEFAULTS[opts.app];
  opts.dir = opts.dir || defaults.dir;
  opts.urlEnv = opts.urlEnv || defaults.urlEnv;
  return opts;
}

async function tableExists(client, table) {
  const res = await client.query('SELECT to_regclass($1) AS reg', [`public.${table}`]);
  return Boolean(res.rows[0] && res.rows[0].reg);
}

async function readTracking(client) {
  if (!(await tableExists(client, '_ecomate_migrations'))) return [];
  const res = await client.query(
    'SELECT name, app, checksum, adopted FROM _ecomate_migrations ORDER BY name',
  );
  return res.rows;
}

async function readPrismaHistory(client) {
  if (!(await tableExists(client, '_prisma_migrations'))) return null;
  const res = await client.query(
    'SELECT migration_name, checksum, finished_at, rolled_back_at FROM _prisma_migrations ORDER BY migration_name',
  );
  return res.rows;
}

// Validate Prisma history and return the rows still needing adoption.
// Throws (before any write) on failed rows or history missing from repo.
export function planAdoption({ prismaRows, migrations, trackedNames, strictPrismaChecksum = false, log = () => {} }) {
  const byName = new Map(migrations.map((m) => [m.name, m]));
  const appliedNames = new Set(
    prismaRows.filter((r) => r.finished_at && !r.rolled_back_at).map((r) => r.migration_name),
  );
  const failed = prismaRows
    .filter((r) => !r.finished_at && !r.rolled_back_at && !appliedNames.has(r.migration_name))
    .map((r) => r.migration_name);
  if (failed.length > 0) {
    throw new Error(
      `refusing to adopt: _prisma_migrations has failed/partial rows (${failed.join(', ')}). ` +
        'Resolve them manually first (inspect the failed migration, fix or ' +
        'mark it rolled back in _prisma_migrations), then retry the runner.',
    );
  }
  const missing = [...appliedNames].filter((name) => !byName.has(name));
  if (missing.length > 0) {
    throw new Error(
      `refusing to adopt: applied in _prisma_migrations but missing from the repo: ${missing.join(', ')}`,
    );
  }
  const toAdopt = [];
  for (const row of prismaRows) {
    if (!row.finished_at || row.rolled_back_at) continue;
    if (trackedNames.has(row.migration_name)) continue;
    const migration = byName.get(row.migration_name);
    // Prisma's stored checksum is expected to be sha256(migration.sql),
    // but that is unverified against a live DB (STEP 3 report §4.3.2) and
    // one historical checksum was healed by the self-heal script. Warn by
    // default and record the file checksum as going-forward truth;
    // ECOMATE_MIGRATE_STRICT_PRISMA_CHECKSUM=1 makes it a hard failure.
    if (row.checksum && row.checksum !== migration.checksum) {
      const msg =
        `${row.migration_name}: Prisma checksum ${row.checksum} != file sha256 ${migration.checksum}`;
      if (strictPrismaChecksum) throw new Error(`refusing to adopt: ${msg}`);
      log(`[db-migrate] WARNING ${msg}; adopting by name, file checksum recorded`);
    }
    toAdopt.push(migration);
  }
  return toAdopt;
}

// Pure planning: split repo migrations into applied/pending, find drift.
export function planMigrations({ migrations, trackingRows, app }) {
  const wrongApp = trackingRows.filter((r) => r.app !== app);
  if (wrongApp.length > 0) {
    throw new Error(
      `_ecomate_migrations contains rows for app "${wrongApp[0].app}" but this run is for "${app}"; ` +
        'wrong database URL? Refusing to continue.',
    );
  }
  const byName = new Map(migrations.map((m) => [m.name, m]));
  const tracked = new Map(trackingRows.map((r) => [r.name, r]));
  const missingFromRepo = trackingRows.filter((r) => !byName.has(r.name)).map((r) => r.name);
  const drift = trackingRows
    .filter((r) => byName.has(r.name) && byName.get(r.name).checksum !== r.checksum)
    .map((r) => r.name);
  const applied = migrations.filter((m) => tracked.has(m.name)).map((m) => m.name);
  const pending = migrations.filter((m) => !tracked.has(m.name));
  return { applied, pending, drift, missingFromRepo };
}

async function insertTracking(client, { migration, app, executionMs, adopted, runnerId }) {
  await client.query(INSERT_TRACKING_SQL, [
    migration.name,
    app,
    migration.checksum,
    executionMs,
    adopted,
    runnerId,
  ]);
}

async function applyOne(client, migration, { app, runnerId, log }) {
  validateMigration(migration);
  const started = Date.now();
  if (migration.analysis.noTransaction) {
    log(`[db-migrate] applying ${migration.name} (no-transaction)`);
    try {
      await client.query(migration.sql);
    } catch (err) {
      throw new Error(
        `${migration.name} failed outside a transaction: ${err.message}. ` +
          'Partial DDL may remain; fix the cause, then either re-run (if the SQL is ' +
          'idempotent) or record it with: resolve --applied ' + migration.name,
      );
    }
    await insertTracking(client, {
      migration, app, executionMs: Date.now() - started, adopted: false, runnerId,
    });
  } else {
    log(`[db-migrate] applying ${migration.name}`);
    await client.query('BEGIN');
    try {
      await client.query(migration.analysis.transactionalSql);
      await insertTracking(client, {
        migration, app, executionMs: Date.now() - started, adopted: false, runnerId,
      });
      await client.query('COMMIT');
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch { /* connection may be dead */ }
      throw new Error(`${migration.name} failed and was rolled back: ${err.message}`);
    }
  }
  log(`[db-migrate] applied ${migration.name} in ${Date.now() - started}ms`);
}

// Core entry point. `client` is anything with async query(sql, params)
// (a pg Client in production, a fake in tests). Returns a summary object;
// throws on any refusal/failure. status/verify/dry-run perform no writes.
export async function runCommand({
  client,
  command,
  app,
  migrations,
  dryRun = false,
  resolveMode = null,
  resolveName = null,
  strictPrismaChecksum = false,
  allowOutOfOrder = false,
  runnerId = RUNNER_ID,
  log = (line) => console.log(line),
}) {
  const writeMode = (command === 'up' && !dryRun) || command === 'resolve';
  let locked = false;
  try {
    if (writeMode) {
      await client.query('SELECT pg_advisory_lock(hashtext($1))', [`ecomate-migrate:${app}`]);
      locked = true;
      await client.query(TRACKING_TABLE_DDL);
    }

    let trackingRows = await readTracking(client);
    const prismaRows = await readPrismaHistory(client);
    let adopted = [];

    if (prismaRows) {
      const toAdopt = planAdoption({
        prismaRows,
        migrations,
        trackedNames: new Set(trackingRows.map((r) => r.name)),
        strictPrismaChecksum,
        log,
      });
      if (toAdopt.length > 0) {
        if (writeMode) {
          await client.query('BEGIN');
          try {
            for (const migration of toAdopt) {
              await insertTracking(client, {
                migration, app, executionMs: null, adopted: true, runnerId,
              });
            }
            await client.query('COMMIT');
          } catch (err) {
            try { await client.query('ROLLBACK'); } catch { /* ignore */ }
            throw err;
          }
          adopted = toAdopt.map((m) => m.name);
          log(`[db-migrate] adopted ${adopted.length} migration(s) from _prisma_migrations`);
          trackingRows = await readTracking(client);
        } else {
          log(`[db-migrate] would adopt ${toAdopt.length} migration(s) from _prisma_migrations`);
          adopted = toAdopt.map((m) => m.name);
          // Reflect would-be adoption in status/verify/dry-run planning.
          trackingRows = [
            ...trackingRows,
            ...toAdopt.map((m) => ({ name: m.name, app, checksum: m.checksum, adopted: true })),
          ];
        }
      }
    }

    const plan = planMigrations({ migrations, trackingRows, app });
    const summary = {
      app,
      command,
      applied: plan.applied,
      pending: plan.pending.map((m) => m.name),
      adopted,
      drift: plan.drift,
      missingFromRepo: plan.missingFromRepo,
      newlyApplied: [],
    };

    if (command === 'status') {
      for (const name of plan.applied) log(`[db-migrate] applied  ${name}`);
      for (const m of plan.pending) log(`[db-migrate] pending  ${m.name}`);
      for (const name of plan.drift) log(`[db-migrate] DRIFT    ${name} (checksum changed after apply)`);
      log(`[db-migrate] ${plan.applied.length} applied, ${plan.pending.length} pending, ${plan.drift.length} drift`);
      return summary;
    }

    if (plan.drift.length > 0) {
      throw new Error(
        `checksum drift on applied migration(s): ${plan.drift.join(', ')}. ` +
          'Applied migration files must never be edited; add a new migration instead.',
      );
    }
    if (plan.missingFromRepo.length > 0) {
      throw new Error(
        `applied migration(s) missing from the repo: ${plan.missingFromRepo.join(', ')}`,
      );
    }
    // Validate every pending file up front so a bad file fails the run
    // before any DDL, not halfway through the queue.
    for (const migration of plan.pending) validateMigration(migration);

    if (command === 'verify') {
      log(`[db-migrate] verify ok: ${plan.applied.length} applied, ${plan.pending.length} pending, no drift`);
      return summary;
    }

    if (command === 'resolve') {
      const migration = migrations.find((m) => m.name === resolveName);
      if (!migration) throw new Error(`resolve: no such migration in repo: ${resolveName}`);
      if (plan.applied.includes(resolveName)) {
        throw new Error(`resolve: ${resolveName} is already recorded as applied`);
      }
      if (resolveMode === 'applied') {
        await insertTracking(client, {
          migration, app, executionMs: null, adopted: false, runnerId,
        });
        log(`[db-migrate] resolved ${resolveName} as applied (no SQL run)`);
        summary.newlyApplied = [resolveName];
        return summary;
      }
      // retry: only the earliest pending migration may be retried, so
      // history can never be applied out of order by hand.
      if (plan.pending.length === 0 || plan.pending[0].name !== resolveName) {
        throw new Error(
          `resolve --retry: ${resolveName} is not the earliest pending migration ` +
            `(${plan.pending.length ? plan.pending[0].name : 'none pending'})`,
        );
      }
      await applyOne(client, migration, { app, runnerId, log });
      summary.newlyApplied = [resolveName];
      return summary;
    }

    // command === 'up'
    if (plan.pending.length > 0 && plan.applied.length > 0 && !allowOutOfOrder) {
      const newestApplied = plan.applied[plan.applied.length - 1];
      const outOfOrder = plan.pending.filter((m) => m.name < newestApplied).map((m) => m.name);
      if (outOfOrder.length > 0) {
        throw new Error(
          `pending migration(s) older than newest applied (${newestApplied}): ${outOfOrder.join(', ')}. ` +
            'History divergence; rename the new migration(s) with a current timestamp, or set ' +
            'ECOMATE_MIGRATE_ALLOW_OUT_OF_ORDER=1 if applying them late is intended.',
        );
      }
    }
    if (dryRun) {
      for (const m of plan.pending) log(`[db-migrate] would apply ${m.name}`);
      log(`[db-migrate] dry-run: ${plan.pending.length} pending, nothing written`);
      return summary;
    }
    for (const migration of plan.pending) {
      await applyOne(client, migration, { app, runnerId, log });
      summary.newlyApplied.push(migration.name);
    }
    log(
      plan.pending.length === 0
        ? `[db-migrate] up to date (${plan.applied.length} applied)`
        : `[db-migrate] applied ${summary.newlyApplied.length} migration(s)`,
    );
    return summary;
  } finally {
    if (locked) {
      try {
        await client.query('SELECT pg_advisory_unlock(hashtext($1))', [`ecomate-migrate:${app}`]);
      } catch { /* lock also dies with the connection */ }
    }
  }
}

function envInt(env, name, fallback) {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${name} must be a non-negative integer, got: ${raw}`);
  }
  return value;
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const opts = parseArgs(argv);
  const connectionString = env[opts.urlEnv];
  if (!connectionString) {
    throw new Error(`${opts.urlEnv} is not set (needed to migrate ${opts.app})`);
  }
  const migrations = await discoverMigrations(opts.dir);
  const { default: pg } = await import('pg');
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    const lockTimeoutMs = envInt(env, 'ECOMATE_MIGRATE_LOCK_TIMEOUT_MS', 30_000);
    const statementTimeoutMs = envInt(env, 'ECOMATE_MIGRATE_STATEMENT_TIMEOUT_MS', 600_000);
    await client.query(
      `SET search_path = public; SET client_min_messages = warning; ` +
        `SET lock_timeout = ${lockTimeoutMs}; SET statement_timeout = ${statementTimeoutMs}`,
    );
    return await runCommand({
      client,
      command: opts.command,
      app: opts.app,
      migrations,
      dryRun: opts.dryRun,
      resolveMode: opts.resolveMode,
      resolveName: opts.resolveName,
      strictPrismaChecksum: env.ECOMATE_MIGRATE_STRICT_PRISMA_CHECKSUM === '1',
      allowOutOfOrder: env.ECOMATE_MIGRATE_ALLOW_OUT_OF_ORDER === '1',
      runnerId: env.ECOMATE_IMAGE_SHA ? `${RUNNER_ID}@${env.ECOMATE_IMAGE_SHA}` : RUNNER_ID,
    });
  } finally {
    await client.end().catch(() => {});
  }
}

const invokedAsScript =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedAsScript) {
  main().catch((err) => {
    console.error(`[db-migrate] ERROR: ${err.message}`);
    process.exit(1);
  });
}
