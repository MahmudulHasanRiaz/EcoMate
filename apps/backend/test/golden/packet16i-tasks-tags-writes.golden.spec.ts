import { Client, Pool } from 'pg';
import { DatabaseService, type DatabaseConfig } from '../../src/database';
import { TasksDrizzleRepository } from '../../src/tasks/tasks-drizzle.repository';
import { TagsDrizzleRepository } from '../../src/tags/tags-drizzle.repository';
import { assertZeroDiff } from './canonical';
import { bootGoldenDb, type GoldenDb } from './embedded-pg';

/**
 * Golden equivalence + isolation + rollback, packet16-I (DEC-22):
 * 'tasks.writes' (create incl. displayId max+1, update, remove,
 * bulkDelete, bulkUpdate) + 'tags.writes' (create, update, remove,
 * bulkDelete, merge) on embedded PG. Timer/time-entry writes are
 * excluded (one-active exactly-once state machine, stays Prisma).
 * Tenant B trap rows share displayId/slug; cross-tenant ids must
 * P2025 / count 0, never touch B. Merge rollback: a golden-only
 * CHECK caps productCount so the increment fails AFTER the
 * ProductTag copy — copies must roll back, remove-tag survives.
 */
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const C = '33333333-3333-4333-8333-333333333333';
const W = '2026-12-01 10:00:00';

const SCHEMA = `
CREATE TYPE "TaskStatus" AS ENUM ('backlog','todo','in progress','done','canceled');
CREATE TYPE "TaskLabel" AS ENUM ('bug','feature','documentation');
CREATE TYPE "TaskPriority" AS ENUM ('low','medium','high','critical');
CREATE OR REPLACE FUNCTION enforce_tenant_id() RETURNS trigger AS $$
DECLARE ctx text;
BEGIN
  ctx := NULLIF(current_setting('app.tenant_id', true), '');
  IF ctx IS NULL OR ctx = '' THEN RAISE EXCEPTION 'tenant context missing'; END IF;
  NEW.tenant_id := ctx::uuid; RETURN NEW;
END; $$ LANGUAGE plpgsql;
CREATE TABLE "User" (tenant_id UUID NOT NULL, id TEXT NOT NULL,
  "firstName" TEXT, "lastName" TEXT, email TEXT, PRIMARY KEY (id));
CREATE TABLE "Employee" (tenant_id UUID NOT NULL, id TEXT NOT NULL,
  "employeeId" TEXT, "betterAuthUserId" TEXT, "profilePictureUrl" TEXT,
  PRIMARY KEY (id));
CREATE TABLE "Task" (tenant_id UUID NOT NULL, id TEXT NOT NULL,
  "displayId" TEXT NOT NULL, title TEXT NOT NULL,
  status "TaskStatus" NOT NULL DEFAULT 'todo',
  label "TaskLabel" NOT NULL DEFAULT 'feature',
  priority "TaskPriority" NOT NULL DEFAULT 'medium',
  assignee TEXT, "assignedEmployeeId" TEXT, description TEXT,
  "dueDate" TIMESTAMP(3), "estimatedMinutes" INTEGER,
  "actualMinutes" INTEGER NOT NULL DEFAULT 0, "createdById" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL, "updatedAt" TIMESTAMP(3) NOT NULL,
  PRIMARY KEY (id), UNIQUE (tenant_id, "displayId"));
CREATE TABLE "TaskTimeEntry" (tenant_id UUID NOT NULL, id TEXT NOT NULL,
  "taskId" TEXT, "employeeId" TEXT, "startedAt" TIMESTAMP(3),
  "endedAt" TIMESTAMP(3), "durationSec" INTEGER, status TEXT,
  notes TEXT, source TEXT, "createdAt" TIMESTAMP(3), "updatedAt" TIMESTAMP(3),
  PRIMARY KEY (id));
CREATE TABLE "Tag" (tenant_id UUID NOT NULL, id TEXT NOT NULL,
  name TEXT NOT NULL, slug TEXT NOT NULL,
  "productCount" INTEGER NOT NULL DEFAULT 0
    CHECK ("productCount" <= 100),
  "createdAt" TIMESTAMP(3) NOT NULL, "updatedAt" TIMESTAMP(3) NOT NULL,
  PRIMARY KEY (id), UNIQUE (tenant_id, name), UNIQUE (tenant_id, slug));
CREATE TABLE "ProductTag" (tenant_id UUID NOT NULL,
  "productId" TEXT NOT NULL, "tagId" TEXT NOT NULL
    REFERENCES "Tag"(id) ON DELETE CASCADE,
  PRIMARY KEY ("productId", "tagId"));
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['User','Employee','Task','TaskTimeEntry','Tag','ProductTag'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid) WITH CHECK (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid)', t);
    EXECUTE format('CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id()', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO ecomate_app', t);
  END LOOP;
END $$;
GRANT USAGE ON SCHEMA public TO ecomate_app;`;

let golden: GoldenDb; let db: DatabaseService; let raw: Pool;
let tasks: TasksDrizzleRepository; let tags: TagsDrizzleRepository;
const json = (v: unknown) => JSON.parse(JSON.stringify(v));

async function seed(tenant: string, sql: string, params: unknown[]) {
  await db.withTenant(tenant, async (tx) => { await tx.query(sql, params); });
}
async function countAs(tenant: string, sql: string, params: unknown[] = [tenant]) {
  return db.withTenant(tenant, async (tx) => {
    const r = await tx.query(sql, params); return r[0].n as number;
  });
}

beforeAll(async () => {
  golden = await bootGoldenDb();
  console.log(`[golden-packet16i] mode=${golden.mode} server=${golden.serverVersion}`);
  const owner = new Client({ connectionString: golden.ownerUrl });
  try { await owner.connect(); await owner.query(SCHEMA); }
  finally { await owner.end().catch(() => undefined); }
  const config: DatabaseConfig = {
    enabled: true, connectionString: golden.appUrl, poolMax: 4,
    idleTimeoutMillis: 30_000, connectionTimeoutMillis: 10_000,
    statementTimeoutMs: 30_000, lockTimeoutMs: 5_000,
    idleInTransactionTimeoutMs: 60_000,
    applicationName: 'ecomate-golden-packet16i',
  };
  db = new DatabaseService({ config });
  raw = new Pool({ connectionString: golden.appUrl, max: 2 });
  raw.on('error', () => undefined);
  tasks = new TasksDrizzleRepository(db);
  tags = new TagsDrizzleRepository(db);

  for (const [tenant, uid, eid] of [[A, 'user-a', 'emp-a'], [B, 'user-b', 'emp-b']] as const) {
    await seed(tenant,
      `INSERT INTO "User" AS u (tenant_id,id,"firstName","lastName",email) VALUES ($1,$2,'Ayesha','Rahman','a@x.y')`,
      [tenant, uid]);
    await seed(tenant,
      `INSERT INTO "Employee" AS e (tenant_id,id,"employeeId","betterAuthUserId","profilePictureUrl") VALUES ($1,$2,'EMP-1','central-1',NULL)`,
      [tenant, eid]);
  }
  // A: existing TASK-261217-0007 (next create = 0008); B trap same displayId.
  await seed(A, `INSERT INTO "Task" AS t (tenant_id,id,"displayId",title,status,label,priority,"assignedEmployeeId","createdById","createdAt","updatedAt") VALUES ($1,'task-a1','TASK-261217-0007','পুরনো কাজ','todo','bug','low','emp-a','user-a',$2,$2)`, [A, W]);
  await seed(B, `INSERT INTO "Task" AS t (tenant_id,id,"displayId",title,status,label,priority,"createdById","createdAt","updatedAt") VALUES ($1,'task-b1','TASK-261217-0007','B-SECRET','todo','bug','low','user-b',$2,$2)`, [B, W]);
  // Tags: A keep(2 links)/gone(2 links,1 shared)/cap(100); B trap slug.
  for (const [id, name, slug, pc] of [
    ['tag-keep', 'Cotton', 'cotton', 2], ['tag-gone', 'Suti', 'suti', 2],
    ['tag-cap', 'Cap', 'cap', 100], ['tag-del', 'Del', 'del', 0],
  ] as const) {
    await seed(A, `INSERT INTO "Tag" AS t (tenant_id,id,name,slug,"productCount","createdAt","updatedAt") VALUES ($1,$2,$3,$4,$5,$6,$6)`,
      [A, id, name, slug, pc, W]);
  }
  await seed(B, `INSERT INTO "Tag" AS t (tenant_id,id,name,slug,"productCount","createdAt","updatedAt") VALUES ($1,'tag-b1','Cotton','cotton',9,$2,$2)`, [B, W]);
  for (const [pid, tid] of [['p1', 'tag-keep'], ['p2', 'tag-keep'],
    ['p2', 'tag-gone'], ['p3', 'tag-gone'], ['p9', 'tag-cap']] as const) {
    await seed(A, `INSERT INTO "ProductTag" AS pt (tenant_id,"productId","tagId") VALUES ($1,$2,$3)`, [A, pid, tid]);
  }
  // p3 also on cap? No: merge gone->cap moves p3 (p2 not on cap: moves 2, cap 100+2 fails).
}, 120_000);

afterAll(async () => {
  await raw?.end().catch(() => undefined);
  await golden?.stop().catch(() => undefined);
});

describe('packet16i tasks.writes golden', () => {
  it('create: displayId max+1, enum label stored, include shape, defaults', async () => {
    const created = await tasks.createTask(A, 'TASK-261217', {
      title: 'নতুন কাজ', status: 'in_progress', label: 'feature',
      priority: 'high', assignedEmployeeId: 'emp-a',
      estimatedMinutes: 90, description: null,
      dueDate: new Date('2026-12-20T00:00:00.000Z'), createdById: 'user-a',
    });
    expect(created.displayId).toBe('TASK-261217-0008');
    expect(created.status).toBe('in_progress');
    expect(created.actualMinutes).toBe(0);
    expect(created.createdBy).toEqual({
      id: 'user-a', firstName: 'Ayesha', lastName: 'Rahman', email: 'a@x.y',
    });
    expect(created.assignedEmployee?.employeeId).toBe('EMP-1');
    expect(created.dueDate).toEqual(new Date('2026-12-20T00:00:00.000Z'));
    expect(created.createdAt).toBeInstanceOf(Date);
    const stored = await db.withTenant(A, async (tx) =>
      tx.query(`SELECT status::text AS s FROM "Task" t WHERE t.tenant_id=$1 AND t.id=$2`, [A, created.id]));
    expect(stored[0].s).toBe('in progress');
    // Empty tenant C: sequence starts at 0001, enum defaults apply.
    const c = await tasks.createTask(C, 'TASK-261217', {
      title: 'C', assignedEmployeeId: null, estimatedMinutes: null,
      dueDate: null, createdById: 'nobody',
    });
    expect(c.displayId).toBe('TASK-261217-0001');
    expect([c.status, c.label, c.priority]).toEqual(['todo', 'feature', 'medium']);
    expect(c.createdBy).toBeNull();
  });

  it('update partial + null-clear; cross-tenant/missing -> P2025, B untouched', async () => {
    const updated = await tasks.updateTask(A, 'task-a1', {
      title: 'হালনাগাদ', status: 'done', assignedEmployeeId: null,
    });
    expect(updated.title).toBe('হালনাগাদ');
    expect(updated.status).toBe('done');
    expect(updated.assignedEmployee).toBeNull();
    expect(updated.label).toBe('bug'); // untouched field kept
    await expect(tasks.updateTask(A, 'task-b1', { title: 'HACK' }))
      .rejects.toMatchObject({ code: 'P2025' });
    await expect(tasks.updateTask(A, 'missing', { title: 'X' }))
      .rejects.toMatchObject({ code: 'P2025' });
    const b = await tasks.findOne(B, 'task-b1');
    expect(b?.title).toBe('B-SECRET');
  });

  it('bulkUpdate/bulkDelete counts, dup+foreign ids ignored; remove P2025', async () => {
    expect(await tasks.bulkUpdateTasks(A, ['task-a1', 'task-b1', 'task-a1'],
      { priority: 'critical' })).toBe(1);
    expect(await tasks.bulkUpdateTasks(A, [], { status: 'done' })).toBe(0);
    await expect(tasks.deleteTask(A, 'task-b1'))
      .rejects.toMatchObject({ code: 'P2025' });
    expect(await tasks.bulkDeleteTasks(A, ['task-b1'])).toBe(0);
    await tasks.deleteTask(C, (await tasks.findAll(C, { page: 1, perPage: 10 })).data[0].id);
    expect(await countAs(B, `SELECT count(*)::int AS n FROM "Task" t WHERE t.tenant_id=$1`)).toBe(1);
  });
});

describe('packet16i tags.writes golden', () => {
  it('create shape; slug conflict null (A) but same slug free in C', async () => {
    const created = await tags.createTag(A, { name: 'Linen', slug: 'linen' });
    expect(created).toMatchObject({ tenantId: A, name: 'Linen', slug: 'linen', productCount: 0 });
    expect(created?.createdAt).toBeInstanceOf(Date);
    expect(await tags.createTag(A, { name: 'Other', slug: 'cotton' })).toBeNull();
    expect(await tags.createTag(C, { name: 'Cotton', slug: 'cotton' }))
      .toMatchObject({ tenantId: C, slug: 'cotton' });
  });

  it('update: rename ok, slug clash null, cross-tenant P2025', async () => {
    const updated = await tags.updateTag(A, 'tag-del', { name: 'Renamed' });
    expect(updated).toMatchObject({ id: 'tag-del', name: 'Renamed', slug: 'del' });
    expect(await tags.updateTag(A, 'tag-del', { slug: 'cotton' })).toBeNull();
    await expect(tags.updateTag(A, 'tag-b1', { name: 'HACK' }))
      .rejects.toMatchObject({ code: 'P2025' });
    const b = await tags.findOne(B, 'tag-b1');
    expect(b).toMatchObject({ name: 'Cotton', productCount: 9 });
  });

  it('merge: links copied once, productCount += moved, remove cascades', async () => {
    expect(await tags.mergeTags(A, 'tag-keep', 'tag-gone')).toBe('ok');
    const keep = await tags.findOne(A, 'tag-keep');
    expect(keep?.productCount).toBe(3); // 2 + p3 only (p2 already linked)
    expect(keep?._count.products).toBe(3);
    expect(await tags.findOne(A, 'tag-gone')).toBeNull();
    expect(await countAs(A,
      `SELECT count(*)::int AS n FROM "ProductTag" pt WHERE pt.tenant_id=$1 AND pt."tagId"='tag-gone'`)).toBe(0);
    expect(await tags.mergeTags(A, 'tag-keep', 'tag-gone')).toBe('remove-not-found');
    expect(await tags.mergeTags(A, 'tag-b1', 'tag-keep')).toBe('keep-not-found');
  });

  it('merge rollback: increment CHECK failure undoes link copies + delete', async () => {
    // tag-cap productCount=100 (CHECK cap); merging tag-keep (3 links,
    // none on cap) in would copy 3 links then fail 100+3.
    await expect(tags.mergeTags(A, 'tag-cap', 'tag-keep')).rejects.toThrow();
    expect(await countAs(A,
      `SELECT count(*)::int AS n FROM "ProductTag" pt WHERE pt.tenant_id=$1 AND pt."tagId"='tag-cap'`)).toBe(1);
    expect((await tags.findOne(A, 'tag-keep'))?.productCount).toBe(3);
    expect((await tags.findOne(A, 'tag-cap'))?.productCount).toBe(100);
  });

  it('bulkDelete/remove counts + isolation; no-GUC raw pool = 0 rows', async () => {
    expect(await tags.bulkDeleteTags(A, ['tag-del', 'tag-b1', 'tag-del'])).toBe(1);
    await expect(tags.deleteTag(A, 'tag-b1'))
      .rejects.toMatchObject({ code: 'P2025' });
    const client = await raw.connect();
    try {
      for (const t of ['Task', 'Tag', 'ProductTag']) {
        const r = await client.query(`SELECT count(*)::int AS n FROM "${t}"`);
        expect(r.rows[0].n).toBe(0);
      }
    } finally { client.release(); }
    assertZeroDiff('b-tag-untouched', json({ name: 'Cotton', slug: 'cotton' }),
      json({ name: (await tags.findOne(B, 'tag-b1'))?.name, slug: 'cotton' }));
  });
});
