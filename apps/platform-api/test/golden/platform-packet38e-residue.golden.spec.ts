/**
 * Golden, Packet38 batch E platform residue.
 * Real embedded PostgreSQL, no mocks for DB legs.
 *
 * Scope: controller actor threading for the five CMS write
 * surfaces whose controllers passed only `user.id` while the
 * service SQL path mints an operator context from {id, role}
 * (blog.writes 9 endpoints, case-studies.writes 3,
 * client-reviews.writes 3, features.writes 3, landing.writes 5
 * = 23 endpoints). With a writes flag ON the old threading
 * fail-closed in writeCtx (blog/case/client/landing) or stayed
 * Prisma (features guardRead); now the guard user threads
 * through controller -> service -> withPlatform, D1 audit
 * in-tx fail-closed, purpose allowlist strict (SUPPORT cannot
 * mint a write purpose), flag OFF = Prisma fallback with the
 * same actorId/audit (captured via a prisma stub — fallback
 * leg only, DB legs are real). Existing closures/purposes
 * only, all OFF in production, no shared registry/env change.
 * Leads writes stay pinned (claim soak not done, no
 * leads.writes closure); billing caller-tx primitives stay
 * fallback-by-design (whole-op SQL counterparts exist);
 * media-storage actorless merge stays pinned (media-storage
 * job not registered for media.write — attribution call).
 */
// @ts-nocheck
process.env.TZ = 'UTC';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Client } from 'pg';
import {
  ClosureFlagsService,
  PlatformDatabaseService,
  type DatabaseConfig,
} from '../../src/database';
import { BlogController } from '../../src/blog/blog.controller';
import { BlogService } from '../../src/blog/blog.service';
import { CaseStudiesController } from '../../src/case-studies/case-studies.controller';
import { CaseStudiesService } from '../../src/case-studies/case-studies.service';
import { ClientReviewsController } from '../../src/client-reviews/client-reviews.controller';
import { ClientReviewsService } from '../../src/client-reviews/client-reviews.service';
import { FeaturesController } from '../../src/features/features.controller';
import { FeaturesService } from '../../src/features/features.service';
import { LandingContentController } from '../../src/landing-content/landing-content.controller';
import { LandingContentService } from '../../src/landing-content/landing-content.service';
import { bootGoldenDb, type GoldenDb } from './embedded-pg';

const OP = '11111111-1111-4111-8111-111111111111';
const USER = { id: OP, role: 'SUPERADMIN' };
const SUPPORT = { id: OP, role: 'SUPPORT' };
const T = (iso: string) => new Date(iso);
const SECRET_SENTINEL = 'hash-SECRET-38e';

let golden: GoldenDb;
let db: PlatformDatabaseService;
let owner: Client;

/** Prisma stub that proves the SQL path never touches Prisma. */
function prismaForbidden() {
  return new Proxy(
    {},
    {
      get(_t, prop) {
        throw new Error(`Prisma touched on SQL path: ${String(prop)}`);
      },
    },
  );
}
const auditForbidden = {
  record: async () => {
    throw new Error('AuditService.record touched on SQL path (D1 in-tx)');
  },
};

function flagsOn() {
  return new ClosureFlagsService({
    env: {
      PLATFORM_DRIZZLE_DATABASE_ENABLED: 'true',
      PLATFORM_DRIZZLE_CLOSURES:
        'blog.writes,case-studies.writes,client-reviews.writes,' +
        'features.writes,features.reads,landing.writes',
    } as NodeJS.ProcessEnv,
    auditLog: () => undefined,
    warnLog: () => undefined,
  });
}
function flagsOff() {
  return new ClosureFlagsService({
    env: {} as NodeJS.ProcessEnv,
    auditLog: () => undefined,
    warnLog: () => undefined,
  });
}

async function auditRows(action: string) {
  const r = await owner.query(
    'SELECT "actorType", "actorId", action, entity, "entityId", after ' +
      'FROM "AuditLog" WHERE action = $1 ORDER BY "createdAt" ASC, id ASC',
    [action],
  );
  return r.rows;
}
async function countRows(table: string, where = '', params: unknown[] = []) {
  const r = await owner.query(
    `SELECT count(*)::text AS n FROM "${table}" ${where}`,
    params,
  );
  return Number(r.rows[0].n);
}

beforeAll(async () => {
  golden = await bootGoldenDb();
  const schemaSql = fs.readFileSync(
    path.join(__dirname, 'platform-p2-schema.sql'),
    'utf8',
  );
  owner = new Client({ connectionString: golden.ownerUrl });
  await owner.connect();
  await owner.query("SET TIME ZONE 'UTC'");
  await owner.query(schemaSql);
  await owner.query(
    'GRANT INSERT, UPDATE, DELETE ON "BlogPost", "BlogCategory", ' +
      '"BlogTag", "BlogPostTag", "CaseStudy", "ClientReview", ' +
      '"Feature", "LandingContent", "LandingContentRevision" ' +
      'TO platform_app',
  );
  await owner.query(
    'INSERT INTO "PlatformUser" (id, email, "passwordHash", name, role, ' +
      'status, "mfaRecoveryCodes", "failedLoginCount", "createdAt", "updatedAt") ' +
      'VALUES ($1, $2, $3, $4, $5, $6, $7, 0, $8, $8)',
    [
      OP,
      'op@example.com',
      SECRET_SENTINEL,
      'Op',
      'SUPERADMIN',
      'ACTIVE',
      [],
      T('2026-12-01T00:00:00.000Z'),
    ],
  );
  await owner.query(
    'INSERT INTO "Feature" (key, name, category, kind, "createdAt", "updatedAt") ' +
      "VALUES ('smtp_server', 'SMTP server', 'email', 'INITIAL', $1, $1)",
    [T('2026-12-01T00:00:00.000Z')],
  );
  const config: DatabaseConfig = {
    enabled: true,
    connectionString: golden.appUrl,
    poolMax: 4,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    statementTimeoutMs: 30_000,
    lockTimeoutMs: 5_000,
    idleInTransactionTimeoutMs: 60_000,
    applicationName: 'ecomate-platform-golden-packet38e',
  };
  db = new PlatformDatabaseService({ config });
});

afterAll(async () => {
  await db?.onModuleDestroy().catch(() => undefined);
  await owner?.end().catch(() => undefined);
  await golden?.stop().catch(() => undefined);
});

describe('Packet38-E controller actor threading (flag ON, SQL path)', () => {
  it('blog.writes: createCategory via controller, audit in-tx, no Prisma', async () => {
    const controller = new BlogController(
      new BlogService(prismaForbidden(), auditForbidden, db, flagsOn()),
    );
    const row = await controller.createCategory(
      { nameEn: 'Guides', nameBn: 'গাইড' } as never,
      USER,
    );
    expect(row.slug).toBeTruthy();
    expect(await countRows('BlogCategory')).toBe(1);
    const audits = await auditRows('blog.category.create');
    expect(audits).toHaveLength(1);
    expect(audits[0].actorId).toBe(OP);
    expect(JSON.stringify(audits)).not.toContain(SECRET_SENTINEL);
  });

  it('case-studies.writes + client-reviews.writes: create via controllers', async () => {
    const cases = new CaseStudiesController(
      new CaseStudiesService(prismaForbidden(), auditForbidden, db, flagsOn()),
    );
    const study = await cases.create(
      {
        title: 'Dhaka story',
        slug: 'dhaka-story-38e',
        client: 'Seed Co',
        businessType: 'Fashion',
        problem: 'P',
        solution: 'S',
        outcome: 'O',
      } as never,
      USER,
    );
    expect(study.slug).toBe('dhaka-story-38e');
    const reviews = new ClientReviewsController(
      new ClientReviewsService(
        prismaForbidden(),
        auditForbidden,
        db,
        flagsOn(),
      ),
    );
    const review = await reviews.create(
      {
        reviewerName: 'A Rahman',
        companyName: 'Seed Co',
        quoteEn: 'Great',
        caseStudyId: study.id,
      } as never,
      USER,
    );
    expect(review.reviewerName).toBe('A Rahman');
    expect(await auditRows('case-study.create')).toHaveLength(1);
    expect(await auditRows('client-review.create')).toHaveLength(1);
  });

  it('features.writes: update via controller (guardRead + write SQL)', async () => {
    const controller = new FeaturesController(
      new FeaturesService(
        prismaForbidden(),
        auditForbidden,
        {} as never,
        db,
        flagsOn(),
      ),
    );
    const row = await controller.update(
      'smtp_server',
      { scope: 'tenant' } as never,
      USER,
    );
    expect(row.key).toBe('smtp_server');
    expect(row.scope).toBe('tenant');
    const audits = await auditRows('feature.update');
    expect(audits).toHaveLength(1);
    expect(audits[0].actorId).toBe(OP);
  });

  it('landing.writes: create + publish via controller', async () => {
    const cache = { purge: async () => ({ revalidated: true }) };
    const controller = new LandingContentController(
      new LandingContentService(
        prismaForbidden(),
        auditForbidden,
        cache as never,
        db,
        flagsOn(),
      ),
    );
    const row = await controller.create(
      {
        section: 'faq',
        key: 'faq-38e',
        locale: 'en',
        value: { q: 'Q', a: 'A' },
      } as never,
      USER,
    );
    const published = await controller.publish(row.id, USER);
    expect(published.status).toBe('published');
    expect(await auditRows('landing-content.create')).toHaveLength(1);
    expect(await auditRows('landing-content.publish')).toHaveLength(1);
  });

  it('purpose allowlist strict: SUPPORT cannot mint blog.write, nothing written', async () => {
    const before = await countRows('BlogCategory');
    const controller = new BlogController(
      new BlogService(prismaForbidden(), auditForbidden, db, flagsOn()),
    );
    await expect(
      controller.createCategory(
        { nameEn: 'Nope', nameBn: 'না' } as never,
        SUPPORT,
      ),
    ).rejects.toThrow();
    expect(await countRows('BlogCategory')).toBe(before);
  });

  it('D1 fail-closed: audit FK failure rolls back the mutation', async () => {
    const ghost = {
      id: '99999999-9999-4999-8999-999999999999',
      role: 'SUPERADMIN',
    };
    const before = await countRows('BlogTag');
    const controller = new BlogController(
      new BlogService(prismaForbidden(), auditForbidden, db, flagsOn()),
    );
    await expect(
      controller.createTag({ nameEn: 'Ghost', nameBn: 'ভূত' } as never, ghost),
    ).rejects.toThrow();
    expect(await countRows('BlogTag')).toBe(before);
  });
});

describe('Packet38-E flag OFF parity (Prisma fallback, same actorId)', () => {
  it('blog createCategory flag OFF: Prisma leg + audit actorId unchanged', async () => {
    const calls: unknown[] = [];
    const prisma = {
      blogCategory: {
        findUnique: async () => null,
        create: async ({ data }: never) => {
          calls.push(data);
          return { id: 'cat-off', ...data };
        },
      },
    };
    const audits: unknown[] = [];
    const audit = {
      record: async (row: unknown) => {
        audits.push(row);
      },
    };
    const controller = new BlogController(
      new BlogService(prisma as never, audit as never, db, flagsOff()),
    );
    const row = await controller.createCategory(
      { nameEn: 'Offline', nameBn: 'অফলাইন', slug: 'offline-38e' } as never,
      USER,
    );
    expect(row.id).toBe('cat-off');
    expect(calls).toHaveLength(1);
    expect(audits).toHaveLength(1);
    expect((audits[0] as { actorId: string }).actorId).toBe(OP);
  });

  it('features update flag OFF: Prisma guard+write, audit actorId unchanged', async () => {
    const audits: unknown[] = [];
    const prisma = {
      feature: {
        findUnique: async () => ({
          key: 'smtp_server',
          kind: 'INITIAL',
          scope: null,
          withoutAccess: null,
        }),
        update: async ({ data }: never) => ({
          key: 'smtp_server',
          name: 'SMTP server',
          description: null,
          category: 'email',
          dependencies: [],
          unit: null,
          isActive: true,
          sortOrder: 0,
          kind: 'INITIAL',
          scope: (data as { scope: string }).scope,
          withoutAccess: null,
          addOnId: null,
          addOn: null,
        }),
      },
    };
    const audit = {
      record: async (row: unknown) => {
        audits.push(row);
      },
    };
    const controller = new FeaturesController(
      new FeaturesService(
        prisma as never,
        audit as never,
        {} as never,
        db,
        flagsOff(),
      ),
    );
    const row = await controller.update(
      'smtp_server',
      { scope: 'platform' } as never,
      USER,
    );
    expect(row.scope).toBe('platform');
    expect((audits[0] as { actorId: string }).actorId).toBe(OP);
  });
});
