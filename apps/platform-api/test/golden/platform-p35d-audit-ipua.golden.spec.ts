/**
 * Golden, packet 35 batch D platform residue: AuditService
 * ip/userAgent records on the SQL path (audit.writes flag ON in
 * this harness only; production OFF). ip/UA ride the minted
 * system context and the facade binds ctx.ip/ctx.userAgent into
 * the AuditLog insert — proven against real embedded PG, with
 * actor-override attribution parity and no Prisma create.
 */
// @ts-nocheck
process.env.TZ = 'UTC';
import { Client } from 'pg';
import { PlatformDatabaseService } from '../../src/database';
import { AuditService } from '../../src/common/audit.service';
import { bootGoldenDb } from './embedded-pg';

const OP = '11111111-1111-4111-8111-111111111111';

const SCHEMA_SQL = `
CREATE TYPE "AuditActorType" AS ENUM ('PLATFORM', 'TENANT', 'SYSTEM');
CREATE TABLE "PlatformUser" (id TEXT PRIMARY KEY);
CREATE TABLE "AuditLog" (
  id TEXT PRIMARY KEY, "actorType" "AuditActorType" NOT NULL,
  "actorId" TEXT REFERENCES "PlatformUser"(id) ON DELETE SET NULL,
  "tenantId" TEXT,
  action TEXT NOT NULL, entity TEXT NOT NULL, "entityId" TEXT,
  before JSONB, after JSONB, ip TEXT, "userAgent" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO platform_app;
`;

let golden: any;
let owner: Client;
let db: any;
let prismaCreates = 0;

function makeAudit(flagOn: boolean) {
  return new AuditService(
    {
      auditLog: {
        create: async () => {
          prismaCreates += 1;
          return {};
        },
      },
    } as never,
    db,
    { isEnabled: () => flagOn } as never,
  );
}

beforeAll(async () => {
  golden = await bootGoldenDb();
  owner = new Client({ connectionString: golden.ownerUrl });
  await owner.connect();
  await owner.query("SET TIME ZONE 'UTC'");
  await owner.query(SCHEMA_SQL);
  await owner.query('INSERT INTO "PlatformUser" (id) VALUES ($1)', [OP]);
  db = new PlatformDatabaseService({
    config: {
      enabled: true,
      connectionString: golden.appUrl,
      poolMax: 4,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 10000,
      statementTimeoutMs: 30000,
      lockTimeoutMs: 5000,
      idleInTransactionTimeoutMs: 60000,
      applicationName: 'ecomate-platform-golden-p35d',
    },
  });
}, 120000);

afterAll(async () => {
  await db?.onModuleDestroy?.();
  await owner?.end();
  await golden?.stop();
});

describe('packet35-D audit ip/userAgent SQL leg', () => {
  it('flag on: ip/UA stored via ctx, PLATFORM actor override, no Prisma', async () => {
    await makeAudit(true).record({
      actorId: OP,
      action: 'auth.login',
      entity: 'PlatformUser',
      entityId: OP,
      ip: '203.0.113.7',
      userAgent: 'golden-agent/1.0',
      after: { ok: true },
    });
    expect(prismaCreates).toBe(0);
    const r = await owner.query(
      'SELECT "actorType","actorId",ip,"userAgent",after FROM "AuditLog" WHERE action=$1',
      ['auth.login'],
    );
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0].actorType).toBe('PLATFORM');
    expect(r.rows[0].actorId).toBe(OP);
    expect(r.rows[0].ip).toBe('203.0.113.7');
    expect(r.rows[0].userAgent).toBe('golden-agent/1.0');
    expect(r.rows[0].after).toEqual({ ok: true });
  });

  it('flag on: ip-only and UA-only records keep the other column NULL', async () => {
    const audit = makeAudit(true);
    await audit.record({
      actorId: OP,
      action: 'auth.ip.only',
      entity: 'PlatformUser',
      entityId: OP,
      ip: '198.51.100.4',
    });
    await audit.record({
      actorId: OP,
      action: 'auth.ua.only',
      entity: 'PlatformUser',
      entityId: OP,
      userAgent: 'ua-only-agent',
    });
    const r = await owner.query(
      'SELECT action,ip,"userAgent" FROM "AuditLog" WHERE action LIKE $1 ORDER BY action',
      ['auth.%.only'],
    );
    expect(r.rows).toEqual([
      { action: 'auth.ip.only', ip: '198.51.100.4', userAgent: null },
      { action: 'auth.ua.only', ip: null, userAgent: 'ua-only-agent' },
    ]);
    expect(prismaCreates).toBe(0);
  });

  it('flag off: ip/UA record stays Prisma, no SQL row', async () => {
    await makeAudit(false).record({
      actorId: OP,
      action: 'auth.login.off',
      entity: 'PlatformUser',
      entityId: OP,
      ip: '203.0.113.8',
      userAgent: 'off-agent',
    });
    expect(prismaCreates).toBe(1);
    const r = await owner.query(
      'SELECT count(*)::int AS n FROM "AuditLog" WHERE action=$1',
      ['auth.login.off'],
    );
    expect(r.rows[0].n).toBe(0);
  });
});
