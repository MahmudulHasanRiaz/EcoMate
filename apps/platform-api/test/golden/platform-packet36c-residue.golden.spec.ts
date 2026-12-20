/**
 * Golden equivalence, Packet36 batch C platform residue.
 * Real embedded PostgreSQL, no mocks for the DB legs.
 * Legs: standalone AuditService ip/userAgent dual-path
 * (audit.writes / audit.write / exact job 'audit-record';
 * ip/UA ride the minted system ctx, facade binds them in-tx
 * D1 fail-closed; gated actorId override attribution parity;
 * actorless SYSTEM+NULL; fail-open record() contract on audit
 * failure; purpose allowlist fail-closed for wrong job and for
 * a secret purpose minted by the audit job). Existing
 * closure/purpose/job only, flag OFF in production — the
 * golden constructs AuditService with the flag stubbed ON to
 * prove the SQL leg; flag-OFF Prisma parity is unit-proven in
 * src/common/audit.service.spec.ts.
 */
// @ts-nocheck
process.env.TZ = 'UTC';
import { Client } from 'pg';
import {
  PlatformDatabaseService,
  mintSystemContext,
} from '../../src/database';
import { AuditService } from '../../src/common/audit.service';
import { bootGoldenDb } from './embedded-pg';

const OP = '11111111-1111-4111-8111-111111111111';
const T1 = '22222222-2222-4222-8222-222222222222';
const GHOST_TENANT = '99999999-9999-4999-8999-999999999999';
const OLD = '2026-11-01T00:00:00.000';

const SCHEMA_SQL = `
CREATE TYPE "AuditActorType" AS ENUM ('PLATFORM','TENANT','SYSTEM');
CREATE TABLE "PlatformUser" (id TEXT PRIMARY KEY);
CREATE TABLE "Tenant" (id TEXT PRIMARY KEY, slug TEXT UNIQUE NOT NULL);
CREATE TABLE "AuditLog" (
  id TEXT PRIMARY KEY, "actorType" "AuditActorType" NOT NULL,
  "actorId" TEXT, "tenantId" TEXT REFERENCES "Tenant"(id) ON DELETE SET NULL,
  action TEXT NOT NULL, entity TEXT NOT NULL, "entityId" TEXT,
  before JSONB, after JSONB, ip TEXT, "userAgent" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO platform_app;
`;

let golden: any;
let owner: Client;
let db: any;
let audit: AuditService;
let prismaCalls: number;

async function auditRows(action: string) {
  const r = await owner.query(
    'SELECT "actorType","actorId","tenantId","entityId",before,after,ip,"userAgent" FROM "AuditLog" WHERE action=$1 ORDER BY "createdAt", id',
    [action],
  );
  return r.rows;
}

beforeAll(async () => {
  golden = await bootGoldenDb();
  owner = new Client({ connectionString: golden.ownerUrl });
  await owner.connect();
  await owner.query("SET TIME ZONE 'UTC'");
  await owner.query(SCHEMA_SQL);
  await owner.query('INSERT INTO "PlatformUser" VALUES ($1)', [OP]);
  await owner.query('INSERT INTO "Tenant" VALUES ($1,$2)', [T1, 't-one']);
  db = new PlatformDatabaseService({
    config: {
      enabled: true,
      connectionString: golden.appUrl,
      poolMax: 4,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      statementTimeoutMs: 30_000,
      lockTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 60_000,
      applicationName: 'ecomate-platform-golden-packet36c',
    },
  } as never);
  prismaCalls = 0;
  const prismaStub = {
    auditLog: {
      create: async () => {
        prismaCalls += 1;
        throw new Error('Prisma path must not run flag-ON');
      },
    },
  };
  audit = new AuditService(
    prismaStub as never,
    db,
    { isEnabled: () => true } as never,
  );
});

afterAll(async () => {
  await db?.onModuleDestroy?.().catch(() => undefined);
  await owner?.end().catch(() => undefined);
  await golden?.stop().catch(() => undefined);
});

describe('AuditService ip/userAgent dual-path (audit.writes)', () => {
  it('ip/UA + actor override: PLATFORM attribution, ip/UA bound in-tx', async () => {
    await audit.record({
      actorId: OP,
      tenantId: T1,
      action: 'auth.login',
      entity: 'PlatformUser',
      entityId: OP,
      after: { method: 'password' },
      ip: '203.0.113.7',
      userAgent: 'packet36c-agent',
    });
    const rows = await auditRows('auth.login');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actorType: 'PLATFORM',
      actorId: OP,
      tenantId: T1,
      entityId: OP,
      ip: '203.0.113.7',
      userAgent: 'packet36c-agent',
    });
    expect(rows[0].after).toEqual({ method: 'password' });
    expect(prismaCalls).toBe(0);
  });

  it('actorless + ip only: SYSTEM + NULL actor, userAgent NULL', async () => {
    await audit.record({
      tenantId: T1,
      action: 'tenant.media.proxy',
      entity: 'Tenant',
      entityId: T1,
      ip: '198.51.100.9',
    });
    const rows = await auditRows('tenant.media.proxy');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actorType: 'SYSTEM',
      actorId: null,
      ip: '198.51.100.9',
      userAgent: null,
    });
  });

  it('no ip/UA: both columns NULL (pre-36c parity)', async () => {
    await audit.record({
      actorId: OP,
      action: 'tenant.cancel',
      entity: 'Tenant',
      entityId: T1,
    });
    const rows = await auditRows('tenant.cancel');
    expect(rows).toHaveLength(1);
    expect(rows[0].ip).toBeNull();
    expect(rows[0].userAgent).toBeNull();
  });

  it('fail-open: audit FK failure never throws, no partial row', async () => {
    await expect(
      audit.record({
        actorId: OP,
        tenantId: GHOST_TENANT,
        action: 'ghost.action',
        entity: 'Tenant',
        entityId: GHOST_TENANT,
        ip: '203.0.113.8',
        userAgent: 'packet36c-agent',
      }),
    ).resolves.toBeUndefined();
    expect(await auditRows('ghost.action')).toHaveLength(0);
  });

  it('D1 fail-closed: audit insert failure rolls back the mutation', async () => {
    const ctx = mintSystemContext({
      job: 'audit-record',
      purpose: 'audit.write' as never,
      operationClass: 'write' as never,
      ip: '203.0.113.10',
      userAgent: 'packet36c-agent',
    });
    await expect(
      db.withPlatform(
        ctx,
        async (tx: any) => {
          await tx.query(
            'INSERT INTO "Tenant" (id, slug) VALUES ($1,$2)',
            ['33333333-3333-4333-8333-333333333333', 'rollback-me'],
          );
        },
        {
          audit: {
            action: 'rollback.action',
            entity: 'Tenant',
            entityId: '33333333-3333-4333-8333-333333333333',
            tenantId: GHOST_TENANT,
          },
        },
      ),
    ).rejects.toThrow();
    const r = await owner.query(
      'SELECT id FROM "Tenant" WHERE slug=$1',
      ['rollback-me'],
    );
    expect(r.rows).toHaveLength(0);
    expect(await auditRows('rollback.action')).toHaveLength(0);
  });

  it('purpose allowlist: wrong job and secret purpose fail closed at mint', () => {
    expect(() =>
      mintSystemContext({
        job: 'not-the-audit-job',
        purpose: 'audit.write' as never,
        operationClass: 'write' as never,
        ip: '203.0.113.11',
      }),
    ).toThrow();
    expect(() =>
      mintSystemContext({
        job: 'audit-record',
        purpose: 'auth.credential.read' as never,
        operationClass: 'read' as never,
      }),
    ).toThrow();
  });
});
