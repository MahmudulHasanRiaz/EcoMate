// Pin TZ before Date/pg parsing (P1 golden precedent).
process.env.TZ = 'UTC';

import * as fs from 'node:fs';
import * as path from 'node:path';
import { Client } from 'pg';
import {
  PLATFORM_PURPOSES,
  PlatformDatabaseService,
  mintOperatorContext,
  type DatabaseConfig,
  type PlatformAuditDescriptor,
  type PlatformPurpose,
  type PlatformTx,
} from '../../src/database';
import {
  caseStudyForUpdate,
  deleteCaseStudy,
  insertCaseStudy,
  updateCaseStudy,
} from '../../src/case-studies/case-studies.drizzle';
import {
  caseStudyExists,
  clientReviewForUpdate,
  deleteClientReview,
  insertClientReview,
  updateClientReview,
} from '../../src/client-reviews/client-reviews.drizzle';
import {
  deleteLandingContent,
  insertLandingContent,
  insertLandingRevision,
  landingContentForUpdate,
  landingRevisionById,
  landingRevisionValueAtVersion,
  updateLandingContent,
} from '../../src/landing-content/landing-content.drizzle';
import { assertZeroDiff } from './canonical';
import { bootGoldenDb, type GoldenDb } from './embedded-pg';

/**
 * Golden equivalence, platform P4-B content writes ('landing.writes',
 * 'case-studies.writes', 'client-reviews.writes', flag OFF in the
 * app). Real embedded PostgreSQL, no mocks: the write closure
 * functions run inside PlatformDatabaseService.withPlatform as
 * platform_app (write DML granted in setup on top of the P2 schema's
 * SELECT + AuditLog-INSERT grants), with the audit descriptor the
 * service passes, so the AuditLog row lands in the same tx (D1).
 * Shapes are canonical-JSON zero-diff against hand-built Prisma
 * shapes; generated ids/timestamps are taken from the actual row
 * (and separately asserted: uuid shape, createdAt = updatedAt on
 * insert, updatedAt bump + createdAt preserved on update).
 *
 * Purpose stand-in, stated plainly: 'landing.write' /
 * 'case-studies.write' / 'client-reviews.write' are registered by
 * the coordinator integration packet (registry + purpose tables +
 * env are outside this batch's scope). Until then this harness
 * mints the already-registered write purpose 'leads.write' so the
 * facade + in-tx audit mechanics are still proven on a real DB;
 * once the purposes land, the helper below picks the real ones
 * automatically. Service-level dual-path selection (flag check,
 * publish no-op sentinel, 409 body) is NOT proven here — it cannot
 * mint its context pre-registration and must be re-run by the
 * coordinator after registration, before any flag ON.
 */

const OP = '11111111-1111-4111-8111-111111111111';
const T = (iso: string) => new Date(iso);
type Row = Record<string, unknown>;

function purposeFor(name: string): PlatformPurpose {
  return (PLATFORM_PURPOSES as readonly string[]).includes(name)
    ? (name as PlatformPurpose)
    : 'leads.write';
}

let golden: GoldenDb;
let db: PlatformDatabaseService;
let owner: Client;

async function write<T>(
  purposeName: string,
  fn: (tx: PlatformTx) => Promise<T>,
  audit: PlatformAuditDescriptor | ((result: T) => PlatformAuditDescriptor),
): Promise<T> {
  return db.withPlatform(
    mintOperatorContext({
      operatorId: OP,
      role: 'SUPERADMIN',
      purpose: purposeFor(purposeName),
      operationClass: 'write',
    }),
    fn,
    { audit },
  );
}

async function auditRows(action: string): Promise<Row[]> {
  const r = await owner.query(
    'SELECT "actorType", "actorId", "tenantId", action, entity, ' +
      '"entityId", before, after FROM "AuditLog" WHERE action = $1 ' +
      'ORDER BY "createdAt" ASC, id ASC',
    [action],
  );
  return r.rows as Row[];
}

async function countRows(table: string, where = '', params: unknown[] = []) {
  const r = await owner.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM "${table}" ${where}`,
    params,
  );
  return Number(r.rows[0].n);
}

const JSON_COLS = new Set(['value', 'metrics', 'videos', 'galleryImages']);
async function insertRow(table: string, row: Row): Promise<void> {
  const cols = Object.keys(row);
  await owner.query(
    `INSERT INTO "${table}" (${cols.map((c) => `"${c}"`).join(', ')}) ` +
      `VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')})`,
    cols.map((c) =>
      JSON_COLS.has(c) && row[c] !== null ? JSON.stringify(row[c]) : row[c],
    ),
  );
}

const LC_SEED: Row = {
  id: 'lc-seed',
  section: 'hero',
  key: 'headlinePart1',
  locale: 'en',
  value: 'Live headline',
  sortOrder: 1,
  isActive: true,
  status: 'published',
  version: 2,
  createdAt: T('2026-12-01T00:00:00.000Z'),
  updatedAt: T('2026-12-02T00:00:00.000Z'),
};
const CASE_SEED: Row = {
  id: 'case-seed',
  title: 'Seed story',
  slug: 'seed-story',
  client: 'Seed Co',
  businessType: 'Fashion',
  problem: 'P',
  solution: 'S',
  outcome: 'O',
  metrics: [{ stat: '2x', label: 'orders' }],
  featuredImageUrl: null,
  videoUrl: null,
  websiteUrl: null,
  seoTitle: null,
  seoDescription: null,
  isPublished: true,
  createdAt: T('2026-12-01T00:00:00.000Z'),
  updatedAt: T('2026-12-01T00:00:00.000Z'),
  thumbnailType: 'image',
  thumbnailUrl: null,
  thumbnailVideoUrl: null,
  thumbnailAutoplay: false,
  videos: [],
  galleryImages: [],
};

beforeAll(async () => {
  golden = await bootGoldenDb();
  // eslint-disable-next-line no-console
  console.log(
    `[golden-platform-p4b] mode=${golden.mode} server=${golden.serverVersion} ` +
      `purposes landing=${purposeFor('landing.write')} ` +
      `case=${purposeFor('case-studies.write')} ` +
      `reviews=${purposeFor('client-reviews.write')}`,
  );
  const schemaSql = fs.readFileSync(
    path.join(__dirname, 'platform-p2-schema.sql'),
    'utf8',
  );
  owner = new Client({ connectionString: golden.ownerUrl });
  await owner.connect();
  await owner.query("SET TIME ZONE 'UTC'");
  await owner.query(schemaSql);
  // P2 schema grants platform_app SELECT + AuditLog INSERT only;
  // the write closures need DML on exactly their four tables.
  await owner.query(
    'GRANT INSERT, UPDATE, DELETE ON "LandingContent", ' +
      '"LandingContentRevision", "CaseStudy", "ClientReview" ' +
      'TO platform_app',
  );
  await insertRow('PlatformUser', {
    id: OP,
    email: 'op@example.com',
    passwordHash: 'hash-SECRET',
    name: 'Op',
    role: 'SUPERADMIN',
    status: 'ACTIVE',
    avatarKey: null,
    mfaSecret: null,
    mfaPendingSecret: null,
    mfaEnabledAt: null,
    mfaRecoveryCodes: [],
    failedLoginCount: 0,
    lockedUntil: null,
    lastLoginAt: null,
    createdAt: T('2026-12-01T00:00:00.000Z'),
    updatedAt: T('2026-12-01T00:00:00.000Z'),
  });
  await insertRow('LandingContent', LC_SEED);
  await insertRow('CaseStudy', CASE_SEED);
  const config: DatabaseConfig = {
    enabled: true,
    connectionString: golden.appUrl,
    poolMax: 4,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    statementTimeoutMs: 30_000,
    lockTimeoutMs: 5_000,
    idleInTransactionTimeoutMs: 60_000,
    applicationName: 'ecomate-platform-golden-p4b',
  };
  db = new PlatformDatabaseService({ config });
});

afterAll(async () => {
  await db?.onModuleDestroy().catch(() => undefined);
  await owner?.end().catch(() => undefined);
  await golden?.stop().catch(() => undefined);
});

describe('landing.writes', () => {
  it('create: draft v1 shape zero-diff, createdAt=updatedAt, audit in-tx', async () => {
    const row = await write(
      'landing.write',
      (tx) =>
        insertLandingContent(tx, {
          section: 'faq',
          key: 'faq-1',
          locale: 'bn',
          value: { q: 'প্রশ্ন?', a: 'উত্তর' },
          sortOrder: 3,
          isActive: true,
          status: 'draft',
          version: 1,
        }),
      (r) => ({
        action: 'landing-content.create',
        entity: 'LandingContent',
        entityId: r.id,
        after: {
          section: r.section,
          key: r.key,
          locale: r.locale,
          status: r.status,
          version: r.version,
        },
      }),
    );
    expect(row.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(row.createdAt.getTime()).toBe(row.updatedAt.getTime());
    assertZeroDiff(
      'landing create',
      {
        id: row.id,
        section: 'faq',
        key: 'faq-1',
        locale: 'bn',
        value: { q: 'প্রশ্ন?', a: 'উত্তর' },
        sortOrder: 3,
        isActive: true,
        status: 'draft',
        version: 1,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      },
      row,
    );
    const audits = await auditRows('landing-content.create');
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      actorType: 'PLATFORM',
      actorId: OP,
      tenantId: null,
      entity: 'LandingContent',
      entityId: row.id,
      before: null,
      after: {
        section: 'faq',
        key: 'faq-1',
        locale: 'bn',
        status: 'draft',
        version: 1,
      },
    });
  });

  it('duplicate (section,key,locale) -> P2002, rolled back, no audit', async () => {
    await expect(
      write(
        'landing.write',
        (tx) =>
          insertLandingContent(tx, {
            section: 'hero',
            key: 'headlinePart1',
            locale: 'en',
            value: 'dup',
            status: 'draft',
            version: 1,
          }),
        (r) => ({
          action: 'landing-content.create',
          entity: 'LandingContent',
          entityId: r.id,
        }),
      ),
    ).rejects.toMatchObject({ code: 'P2002' });
    expect(await auditRows('landing-content.create')).toHaveLength(1);
    expect(
      await countRows(
        'LandingContent',
        'WHERE section = $1 AND key = $2 AND locale = $3',
        ['hero', 'headlinePart1', 'en'],
      ),
    ).toBe(1);
  });

  it('update published row: snapshot revision + version bump + draft + updatedAt bump', async () => {
    const { before, updated } = await write(
      'landing.write',
      async (tx) => {
        const before = await landingContentForUpdate(tx, 'lc-seed');
        if (!before) throw new Error('seed missing');
        const existing = await landingRevisionValueAtVersion(
          tx,
          before.id,
          before.version,
        );
        expect(existing).toBeNull();
        await insertLandingRevision(tx, {
          landingContentId: before.id,
          version: before.version,
          value: before.value,
          note: 'Published copy — saved automatically before this row was edited.',
        });
        const updated = await updateLandingContent(tx, 'lc-seed', {
          value: 'Edited headline',
          version: before.version + 1,
          status: 'draft',
        });
        return { before, updated: updated! };
      },
      ({ before, updated }) => ({
        action: 'landing-content.update',
        entity: 'LandingContent',
        entityId: 'lc-seed',
        before: { value: before.value, version: before.version },
        after: { value: updated.value, version: updated.version },
      }),
    );
    expect(before.value).toBe('Live headline');
    assertZeroDiff(
      'landing update',
      {
        ...LC_SEED,
        value: 'Edited headline',
        status: 'draft',
        version: 3,
        updatedAt: updated.updatedAt,
      },
      updated,
    );
    expect(updated.createdAt.toISOString()).toBe('2026-12-01T00:00:00.000Z');
    expect(updated.updatedAt.getTime()).toBeGreaterThan(
      T('2026-12-02T00:00:00.000Z').getTime(),
    );
    expect(
      await countRows(
        'LandingContentRevision',
        'WHERE "landingContentId" = $1 AND version = 2',
        ['lc-seed'],
      ),
    ).toBe(1);
    expect(await auditRows('landing-content.update')).toHaveLength(1);
  });

  it('publish + restore + delete closures with audit each', async () => {
    const published = await write(
      'landing.write',
      async (tx) => {
        const before = await landingContentForUpdate(tx, 'lc-seed');
        const updated = await updateLandingContent(tx, 'lc-seed', {
          status: 'published',
        });
        const existing = await landingRevisionValueAtVersion(
          tx,
          'lc-seed',
          before!.version,
        );
        if (!existing) {
          await insertLandingRevision(tx, {
            landingContentId: 'lc-seed',
            version: before!.version,
            value: before!.value,
            actorId: OP,
          });
        }
        return updated!;
      },
      {
        action: 'landing-content.publish',
        entity: 'LandingContent',
        entityId: 'lc-seed',
        before: { status: 'draft', version: 3 },
        after: { status: 'published', version: 3 },
      },
    );
    expect(published.status).toBe('published');
    expect(published.version).toBe(3);

    const rev = await owner.query<{ id: string }>(
      'SELECT id FROM "LandingContentRevision" ' +
        'WHERE "landingContentId" = $1 AND version = 2 LIMIT 1',
      ['lc-seed'],
    );
    const restored = await write(
      'landing.write',
      async (tx) => {
        const before = await landingContentForUpdate(tx, 'lc-seed');
        const revision = await landingRevisionById(tx, rev.rows[0].id);
        expect(revision?.value).toBe('Live headline');
        return (await updateLandingContent(tx, 'lc-seed', {
          value: revision!.value,
          version: before!.version + 1,
          status: 'draft',
        }))!;
      },
      {
        action: 'landing-content.restore',
        entity: 'LandingContent',
        entityId: 'lc-seed',
        after: { version: 4, status: 'draft' },
      },
    );
    expect(restored.value).toBe('Live headline');
    expect(restored.version).toBe(4);
    expect(restored.status).toBe('draft');

    await write(
      'landing.write',
      async (tx) => {
        const before = await landingContentForUpdate(tx, 'lc-seed');
        await deleteLandingContent(tx, 'lc-seed');
        return { before };
      },
      ({ before }) => ({
        action: 'landing-content.delete',
        entity: 'LandingContent',
        entityId: 'lc-seed',
        before: {
          section: before!.section,
          key: before!.key,
          locale: before!.locale,
        },
      }),
    );
    expect(await countRows('LandingContent', 'WHERE id = $1', ['lc-seed'])).toBe(0);
    // Revisions cascade with the row (FK ON DELETE CASCADE).
    expect(
      await countRows('LandingContentRevision', 'WHERE "landingContentId" = $1', [
        'lc-seed',
      ]),
    ).toBe(0);
    for (const action of [
      'landing-content.publish',
      'landing-content.restore',
      'landing-content.delete',
    ]) {
      expect(await auditRows(action)).toHaveLength(1);
    }
  });
});

describe('case-studies.writes', () => {
  it('create/update/delete zero-diff + audit; slug dup -> P2002 no audit', async () => {
    const created = await write(
      'case-studies.write',
      (tx) =>
        insertCaseStudy(tx, {
          title: 'Dhaka Fashion',
          slug: 'dhaka-fashion',
          client: 'Fashion House',
          businessType: 'Fashion',
          problem: 'P',
          solution: 'S',
          outcome: 'O',
          metrics: [{ stat: '2x', label: 'orders' }],
          thumbnailType: 'image',
          thumbnailUrl: null,
          thumbnailVideoUrl: null,
          thumbnailAutoplay: false,
          videos: [],
          galleryImages: [],
          featuredImageUrl: null,
          videoUrl: null,
          websiteUrl: null,
          seoTitle: null,
          seoDescription: null,
          isPublished: false,
        }),
      (r) => ({
        action: 'case-study.create',
        entity: 'CaseStudy',
        entityId: r.id,
        after: { slug: r.slug, title: r.title, isPublished: r.isPublished },
      }),
    );
    assertZeroDiff(
      'case create',
      {
        ...CASE_SEED,
        id: created.id,
        title: 'Dhaka Fashion',
        slug: 'dhaka-fashion',
        client: 'Fashion House',
        isPublished: false,
        createdAt: created.createdAt,
        updatedAt: created.updatedAt,
      },
      created,
    );
    expect(created.createdAt.getTime()).toBe(created.updatedAt.getTime());

    await expect(
      write(
        'case-studies.write',
        (tx) =>
          insertCaseStudy(tx, {
            title: 'Dup',
            slug: 'seed-story',
            client: 'X',
            businessType: 'Y',
            problem: 'P',
            solution: 'S',
            outcome: 'O',
          }),
        (r) => ({
          action: 'case-study.create',
          entity: 'CaseStudy',
          entityId: r.id,
        }),
      ),
    ).rejects.toMatchObject({ code: 'P2002' });
    expect(await auditRows('case-study.create')).toHaveLength(1);

    const updated = await write(
      'case-studies.write',
      async (tx) => {
        const before = await caseStudyForUpdate(tx, created.id);
        expect(before?.slug).toBe('dhaka-fashion');
        return (await updateCaseStudy(tx, created.id, {
          title: 'Renamed',
          websiteUrl: null,
        }))!;
      },
      {
        action: 'case-study.update',
        entity: 'CaseStudy',
        entityId: created.id,
        after: { title: 'Renamed' },
      },
    );
    expect(updated.title).toBe('Renamed');
    expect(updated.createdAt.getTime()).toBe(created.createdAt.getTime());
    expect(updated.updatedAt.getTime()).toBeGreaterThanOrEqual(
      created.updatedAt.getTime(),
    );

    await write(
      'case-studies.write',
      async (tx) => {
        const before = await caseStudyForUpdate(tx, created.id);
        await deleteCaseStudy(tx, created.id);
        return { before };
      },
      ({ before }) => ({
        action: 'case-study.delete',
        entity: 'CaseStudy',
        entityId: created.id,
        before: { slug: before!.slug, title: before!.title },
      }),
    );
    expect(await countRows('CaseStudy', 'WHERE id = $1', [created.id])).toBe(0);
    expect(await auditRows('case-study.update')).toHaveLength(1);
    expect(await auditRows('case-study.delete')).toHaveLength(1);
  });
});

describe('client-reviews.writes', () => {
  it('create (case probe) / update / delete zero-diff + audit', async () => {
    const created = await write(
      'client-reviews.write',
      async (tx) => {
        expect(await caseStudyExists(tx, 'case-seed')).toBe(true);
        expect(await caseStudyExists(tx, 'no-such-case')).toBe(false);
        return insertClientReview(tx, {
          reviewerName: 'Ayesha',
          role: 'Founder',
          companyName: 'Fashion House',
          category: 'Fashion',
          location: 'Dhaka',
          quoteEn: 'Great',
          quoteBn: '',
          websiteUrl: null,
          logoUrl: null,
          rating: 5,
          metrics: [],
          format: 'text',
          videoProvider: 'youtube',
          videoDuration: '',
          caseStudyId: 'case-seed',
          sortOrder: 0,
          isFeatured: false,
          status: 'draft',
          thumbnailType: 'image',
          thumbnailUrl: null,
          thumbnailVideoUrl: null,
          thumbnailAutoplay: false,
          videos: [],
          galleryImages: [],
        });
      },
      (r) => ({
        action: 'client-review.create',
        entity: 'ClientReview',
        entityId: r.id,
        after: {
          reviewerName: r.reviewerName,
          companyName: r.companyName,
          status: r.status,
        },
      }),
    );
    assertZeroDiff(
      'review create',
      {
        id: created.id,
        reviewerName: 'Ayesha',
        role: 'Founder',
        companyName: 'Fashion House',
        category: 'Fashion',
        location: 'Dhaka',
        quoteEn: 'Great',
        quoteBn: '',
        websiteUrl: null,
        logoUrl: null,
        rating: 5,
        metrics: [],
        format: 'text',
        videoProvider: 'youtube',
        videoDuration: '',
        caseStudyId: 'case-seed',
        sortOrder: 0,
        isFeatured: false,
        status: 'draft',
        sourceKey: null,
        createdAt: created.createdAt,
        updatedAt: created.updatedAt,
        thumbnailType: 'image',
        thumbnailUrl: null,
        thumbnailVideoUrl: null,
        thumbnailAutoplay: false,
        videos: [],
        galleryImages: [],
      },
      created,
    );

    const updated = await write(
      'client-reviews.write',
      async (tx) => {
        const before = await clientReviewForUpdate(tx, created.id);
        expect(before?.status).toBe('draft');
        return (await updateClientReview(tx, created.id, {
          status: 'published',
          caseStudyId: null,
        }))!;
      },
      {
        action: 'client-review.update',
        entity: 'ClientReview',
        entityId: created.id,
        after: { status: 'published' },
      },
    );
    expect(updated.status).toBe('published');
    expect(updated.caseStudyId).toBeNull();

    await write(
      'client-reviews.write',
      async (tx) => {
        const before = await clientReviewForUpdate(tx, created.id);
        await deleteClientReview(tx, created.id);
        return { before };
      },
      ({ before }) => ({
        action: 'client-review.delete',
        entity: 'ClientReview',
        entityId: created.id,
        before: {
          reviewerName: before!.reviewerName,
          companyName: before!.companyName,
        },
      }),
    );
    expect(
      await countRows('ClientReview', 'WHERE id = $1', [created.id]),
    ).toBe(0);
    for (const action of [
      'client-review.create',
      'client-review.update',
      'client-review.delete',
    ]) {
      expect(await auditRows(action)).toHaveLength(1);
    }
  });

  it('FK race: bad caseStudyId -> P2003, rolled back, no audit', async () => {
    await expect(
      write(
        'client-reviews.write',
        (tx) =>
          insertClientReview(tx, {
            reviewerName: 'Ghost',
            companyName: 'Nowhere',
            quoteEn: 'boo',
            caseStudyId: 'no-such-case',
          }),
        (r) => ({
          action: 'client-review.create',
          entity: 'ClientReview',
          entityId: r.id,
        }),
      ),
    ).rejects.toMatchObject({ code: 'P2003' });
    expect(await auditRows('client-review.create')).toHaveLength(1);
    expect(
      await countRows('ClientReview', 'WHERE "reviewerName" = $1', ['Ghost']),
    ).toBe(0);
  });
});

describe('D1 audit fail-closed rollback', () => {
  it('audit insert failure rolls back the mutation (no row, no audit)', async () => {
    // Descriptor tenantId points at a non-existent Tenant: the
    // facade's in-tx AuditLog insert hits the tenant FK, so the
    // whole tx — mutation included — must roll back.
    await expect(
      write(
        'case-studies.write',
        (tx) =>
          insertCaseStudy(tx, {
            title: 'Must Not Land',
            slug: 'must-not-land',
            client: 'X',
            businessType: 'Y',
            problem: 'P',
            solution: 'S',
            outcome: 'O',
          }),
        (r) => ({
          action: 'case-study.create',
          entity: 'CaseStudy',
          entityId: r.id,
          tenantId: '22222222-2222-4222-8222-222222222222',
        }),
      ),
    ).rejects.toThrow();
    expect(
      await countRows('CaseStudy', 'WHERE slug = $1', ['must-not-land']),
    ).toBe(0);
    expect(await auditRows('case-study.create')).toHaveLength(1);
  });
});
