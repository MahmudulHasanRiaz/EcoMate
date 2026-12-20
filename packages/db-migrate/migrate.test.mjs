// Unit tests for db-migrate with a fake pg client (no database, no pg
// package needed): node --test packages/db-migrate/migrate.test.mjs
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  analyzeSql,
  discoverMigrations,
  parseArgs,
  runCommand,
  sha256Hex,
} from './migrate.mjs';

// Minimal in-memory stand-in for a pg Client. Records every query and
// simulates the tracking table + _prisma_migrations reads the runner does.
// Migration SQL containing FAIL_MARKER throws, like a DDL error would.
class FakeClient {
  constructor({ tracking = [], prisma = null } = {}) {
    this.tracking = tracking.map((r) => ({ adopted: false, ...r }));
    this.prisma = prisma; // null = table absent
    this.calls = [];
    this.trackingCreated = tracking.length > 0;
  }

  async query(sql, params = []) {
    this.calls.push({ sql, params });
    if (sql.includes('FAIL_MARKER')) throw new Error('syntax error at FAIL_MARKER');
    if (sql.startsWith('SELECT to_regclass')) {
      const table = params[0];
      const exists =
        (table === 'public._ecomate_migrations' && this.trackingCreated) ||
        (table === 'public._prisma_migrations' && this.prisma !== null);
      return { rows: [{ reg: exists ? table : null }] };
    }
    if (sql.startsWith('CREATE TABLE IF NOT EXISTS _ecomate_migrations')) {
      this.trackingCreated = true;
      return { rows: [] };
    }
    if (sql.startsWith('SELECT name, app, checksum, adopted FROM _ecomate_migrations')) {
      return { rows: [...this.tracking].sort((a, b) => a.name.localeCompare(b.name)) };
    }
    if (sql.startsWith('SELECT migration_name')) {
      return { rows: this.prisma ?? [] };
    }
    if (sql.startsWith('INSERT INTO _ecomate_migrations')) {
      const [name, app, checksum, , adopted] = params;
      if (this.tracking.some((r) => r.name === name)) {
        throw new Error(`duplicate key value violates unique constraint: ${name}`);
      }
      this.tracking.push({ name, app, checksum, adopted });
      return { rows: [] };
    }
    return { rows: [] };
  }

  sqlLog() {
    return this.calls.map((c) => c.sql);
  }
}

function migration(name, sql) {
  return { name, path: `${name}/migration.sql`, sql, checksum: sha256Hex(sql), analysis: analyzeSql(sql) };
}

const quiet = () => {};
const base = { app: 'backend', log: quiet };

test('discoverMigrations: lexical order, checksum, lock toml and rollback ignored', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'db-migrate-'));
  for (const [name, sql] of [
    ['20260101000000_second', 'CREATE TABLE b (id int);'],
    ['0001_baseline', 'CREATE TABLE a (id int);'],
  ]) {
    await mkdir(path.join(dir, name));
    await writeFile(path.join(dir, name, 'migration.sql'), sql);
    await writeFile(path.join(dir, name, 'rollback.sql'), 'DROP TABLE a;');
  }
  await writeFile(path.join(dir, 'migration_lock.toml'), 'provider = "postgresql"');
  const found = await discoverMigrations(dir);
  assert.deepEqual(found.map((m) => m.name), ['0001_baseline', '20260101000000_second']);
  assert.equal(found[0].checksum, sha256Hex('CREATE TABLE a (id int);'));
});

test('parseArgs: per-app defaults, resolve validation', () => {
  const opts = parseArgs(['up', '--app', 'platform-api']);
  assert.equal(opts.urlEnv, 'PLATFORM_DATABASE_URL');
  assert.equal(opts.dir, 'prisma/migrations');
  assert.throws(() => parseArgs(['up']), /--app/);
  assert.throws(() => parseArgs(['resolve', '--app', 'backend']), /--applied/);
  assert.throws(() => parseArgs(['up', '--app', 'backend', '--nope']), /unknown argument/);
});

test('up on fresh DB: advisory lock, per-migration BEGIN/sql/insert/COMMIT, unlock', async () => {
  const client = new FakeClient();
  const migrations = [migration('0001_a', 'CREATE TABLE a (id int);'), migration('0002_b', 'CREATE TABLE b (id int);')];
  const summary = await runCommand({ client, command: 'up', migrations, ...base });
  assert.deepEqual(summary.newlyApplied, ['0001_a', '0002_b']);
  const log = client.sqlLog();
  assert.match(log[0], /pg_advisory_lock/);
  assert.match(log.at(-1), /pg_advisory_unlock/);
  const firstBegin = log.indexOf('BEGIN');
  assert.equal(log[firstBegin + 1], 'CREATE TABLE a (id int);');
  assert.match(log[firstBegin + 2], /^INSERT INTO _ecomate_migrations/);
  assert.equal(log[firstBegin + 3], 'COMMIT');
  assert.equal(client.tracking.length, 2);
  assert.ok(client.tracking.every((r) => r.adopted === false && r.app === 'backend'));
});

test('up is idempotent: applied migrations are skipped', async () => {
  const m = migration('0001_a', 'CREATE TABLE a (id int);');
  const client = new FakeClient({ tracking: [{ name: m.name, app: 'backend', checksum: m.checksum }] });
  const summary = await runCommand({ client, command: 'up', migrations: [m], ...base });
  assert.deepEqual(summary.newlyApplied, []);
  assert.ok(!client.sqlLog().includes(m.sql));
});

test('checksum drift on applied migration is a hard failure, nothing applied', async () => {
  const m = migration('0001_a', 'CREATE TABLE a (id int); -- edited');
  const client = new FakeClient({ tracking: [{ name: m.name, app: 'backend', checksum: 'old' }] });
  await assert.rejects(runCommand({ client, command: 'up', migrations: [m], ...base }), /checksum drift/);
  assert.ok(!client.sqlLog().includes(m.sql));
});

test('failed migration rolls back, leaves no tracking row, still unlocks', async () => {
  const client = new FakeClient();
  const migrations = [migration('0001_bad', 'FAIL_MARKER;')];
  await assert.rejects(
    runCommand({ client, command: 'up', migrations, ...base }),
    /0001_bad failed and was rolled back/,
  );
  const log = client.sqlLog();
  assert.ok(log.includes('ROLLBACK'));
  assert.match(log.at(-1), /pg_advisory_unlock/);
  assert.equal(client.tracking.length, 0);
});

test('adoption: Prisma history imported as adopted, newer migration applies', async () => {
  const old = migration('0001_a', 'CREATE TABLE a (id int);');
  const newer = migration('0002_b', 'CREATE TABLE b (id int);');
  const client = new FakeClient({
    prisma: [{ migration_name: '0001_a', checksum: old.checksum, finished_at: new Date(), rolled_back_at: null }],
  });
  const summary = await runCommand({ client, command: 'up', migrations: [old, newer], ...base });
  assert.deepEqual(summary.adopted, ['0001_a']);
  assert.deepEqual(summary.newlyApplied, ['0002_b']);
  assert.equal(client.tracking.find((r) => r.name === '0001_a').adopted, true);
  assert.ok(!client.sqlLog().includes(old.sql), 'adopted SQL must not re-run');
});

test('adoption refuses failed Prisma rows and repo-missing history', async () => {
  const m = migration('0001_a', 'CREATE TABLE a (id int);');
  const failed = new FakeClient({
    prisma: [{ migration_name: '0001_a', checksum: m.checksum, finished_at: null, rolled_back_at: null }],
  });
  await assert.rejects(runCommand({ client: failed, command: 'up', migrations: [m], ...base }), /failed\/partial/);
  assert.equal(failed.tracking.length, 0);

  const missing = new FakeClient({
    prisma: [{ migration_name: '0009_gone', checksum: 'x', finished_at: new Date(), rolled_back_at: null }],
  });
  await assert.rejects(runCommand({ client: missing, command: 'up', migrations: [m], ...base }), /missing from the repo/);
});

test('adoption checksum mismatch warns by default, aborts when strict', async () => {
  const m = migration('0001_a', 'CREATE TABLE a (id int);');
  const prisma = [{ migration_name: '0001_a', checksum: 'different', finished_at: new Date(), rolled_back_at: null }];
  const warnings = [];
  const client = new FakeClient({ prisma });
  await runCommand({ client, command: 'up', migrations: [m], app: 'backend', log: (l) => warnings.push(l) });
  assert.ok(warnings.some((l) => l.includes('WARNING')));
  assert.equal(client.tracking[0].checksum, m.checksum);

  const strict = new FakeClient({ prisma });
  await assert.rejects(
    runCommand({ client: strict, command: 'up', migrations: [m], strictPrismaChecksum: true, ...base }),
    /refusing to adopt/,
  );
});

test('no-transaction directive: runs bare, tracking row after success', async () => {
  const sql = '-- ecomate:no-transaction\nCREATE INDEX CONCURRENTLY idx ON a (id);';
  const client = new FakeClient();
  const summary = await runCommand({ client, command: 'up', migrations: [migration('0001_idx', sql)], ...base });
  assert.deepEqual(summary.newlyApplied, ['0001_idx']);
  assert.ok(!client.sqlLog().includes('BEGIN'));
  const sqlAt = client.sqlLog().indexOf(sql);
  assert.match(client.sqlLog()[sqlAt + 1], /^INSERT INTO _ecomate_migrations/);
});

test('CONCURRENTLY without directive is refused before any DDL', async () => {
  const client = new FakeClient();
  const migrations = [
    migration('0001_ok', 'CREATE TABLE a (id int);'),
    migration('0002_idx', 'CREATE INDEX CONCURRENTLY idx ON a (id);'),
  ];
  await assert.rejects(runCommand({ client, command: 'up', migrations, ...base }), /CONCURRENTLY/);
  assert.ok(!client.sqlLog().includes(migrations[0].sql), 'queue validated up front');
});

test('CONCURRENTLY mentioned only in comments does not trip the guard', async () => {
  const sql = '-- build CONCURRENTLY out of band on huge tables\nCREATE INDEX idx ON a (id);';
  const client = new FakeClient();
  const summary = await runCommand({ client, command: 'up', migrations: [migration('0001_idx', sql)], ...base });
  assert.deepEqual(summary.newlyApplied, ['0001_idx']);
});

test('single outer BEGIN;/COMMIT; pair is stripped into the runner transaction', async () => {
  const sql = '-- header\nBEGIN;\nCREATE TABLE a (id int);\nCOMMIT;\n';
  const client = new FakeClient();
  await runCommand({ client, command: 'up', migrations: [migration('0002_rls', sql)], ...base });
  const executed = client.sqlLog().filter((s) => s.includes('CREATE TABLE a'));
  assert.equal(executed.length, 1);
  assert.ok(!/^\s*BEGIN\s*;/im.test(executed[0]) && !/^\s*COMMIT\s*;/im.test(executed[0]));
  assert.equal(client.sqlLog().filter((s) => s === 'BEGIN').length, 1);
  assert.equal(client.sqlLog().filter((s) => s === 'COMMIT').length, 1);
});

test('status / verify / dry-run write nothing', async () => {
  const m = migration('0001_a', 'CREATE TABLE a (id int);');
  for (const [command, extra] of [['status', {}], ['verify', {}], ['up', { dryRun: true }]]) {
    const client = new FakeClient();
    const summary = await runCommand({ client, command, migrations: [m], ...extra, ...base });
    assert.deepEqual(summary.pending, ['0001_a'], command);
    assert.equal(client.trackingCreated, false, command);
    assert.ok(!client.sqlLog().some((s) => s.startsWith('INSERT') || s === 'BEGIN'), command);
    assert.ok(!client.sqlLog().some((s) => s.includes('pg_advisory_lock')), command);
  }
});

test('wrong-app tracking rows abort (wrong database URL guard)', async () => {
  const m = migration('0001_a', 'CREATE TABLE a (id int);');
  const client = new FakeClient({ tracking: [{ name: m.name, app: 'platform-api', checksum: m.checksum }] });
  await assert.rejects(runCommand({ client, command: 'up', migrations: [m], ...base }), /wrong database URL/);
});

test('pending migration older than newest applied aborts unless allowed', async () => {
  const applied = migration('20260201000000_newer', 'CREATE TABLE b (id int);');
  const late = migration('20260101000000_late', 'CREATE TABLE a (id int);');
  const tracking = [{ name: applied.name, app: 'backend', checksum: applied.checksum }];
  const client = new FakeClient({ tracking });
  await assert.rejects(
    runCommand({ client, command: 'up', migrations: [late, applied], ...base }),
    /older than newest applied/,
  );
  const allowed = new FakeClient({ tracking });
  const summary = await runCommand({
    client: allowed, command: 'up', migrations: [late, applied], allowOutOfOrder: true, ...base,
  });
  assert.deepEqual(summary.newlyApplied, ['20260101000000_late']);
});

test('resolve --applied records without running SQL; --retry runs earliest pending only', async () => {
  const a = migration('0001_a', 'CREATE TABLE a (id int);');
  const b = migration('0002_b', 'CREATE TABLE b (id int);');

  const client = new FakeClient();
  await runCommand({
    client, command: 'resolve', resolveMode: 'applied', resolveName: '0001_a', migrations: [a, b], ...base,
  });
  assert.equal(client.tracking.length, 1);
  assert.ok(!client.sqlLog().includes(a.sql));

  await assert.rejects(
    runCommand({ client, command: 'resolve', resolveMode: 'applied', resolveName: '0001_a', migrations: [a, b], ...base }),
    /already recorded/,
  );
  const fresh = new FakeClient();
  await assert.rejects(
    runCommand({ client: fresh, command: 'resolve', resolveMode: 'retry', resolveName: '0002_b', migrations: [a, b], ...base }),
    /not the earliest pending/,
  );
  const summary = await runCommand({
    client: fresh, command: 'resolve', resolveMode: 'retry', resolveName: '0001_a', migrations: [a, b], ...base,
  });
  assert.deepEqual(summary.newlyApplied, ['0001_a']);
});
