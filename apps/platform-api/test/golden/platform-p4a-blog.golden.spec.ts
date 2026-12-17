// Pin TZ before Date/pg parsing (P1/P2 golden precedent).
process.env.TZ = 'UTC';

import { Client } from 'pg';
import {
  PlatformDatabaseService,
  mintOperatorContext,
  type DatabaseConfig,
  type PlatformAuditDescriptor,
  type PlatformContext,
  type PlatformPurpose,
  type PlatformTx,
} from '../../src/database';
import {
  createBlogCategory,
  createBlogPost,
  createBlogTag,
  deleteBlogCategory,
  deleteBlogTag,
  removeBlogPost,
  updateBlogCategory,
  updateBlogPost,
  updateBlogTag,
  type CreateBlogPostWriteInput,
} from '../../src/blog/blog.writes.drizzle';
import { assertZeroDiff } from './canonical';
import { bootGoldenDb, type GoldenDb } from './embedded-pg';

/**
 * Golden equivalence, platform P4-A blog writes (blog.writes
 * closure). Real embedded PostgreSQL, no mocks: the write closures
 * run inside PlatformDatabaseService.withPlatform as platform_app
 * (blog-table DML + AuditLog INSERT only) with the exact audit
 * descriptors BlogService passes, proving D1 audit-in-tx
 * fail-closed (audit failure rolls the mutation back), Prisma-shape
 * zero-diff (generated id/createdAt/updatedAt normalised after
 * type/relation assertions), slug/FK/cascade semantics, and secret
 * isolation (platform_app cannot read PlatformUser at all).
 *
 * COORDINATOR INTEGRATION: purpose 'blog.write' is not registered
 * yet (shared context.ts/registry/env are coordinator-owned), so
 * this golden mints the already-registered write purpose
 * 'leads.write' as a STAND-IN to prove the facade/audit mechanics.
 * Switch WRITE_PURPOSE to 'blog.write' in the integration change
 * that registers it (roles SUPERADMIN/BILLING) and add the
 * role-negative assertions then; nothing else here changes.
 */
const WRITE_PURPOSE = 'blog.write' as PlatformPurpose;

const OP = '11111111-1111-4111-8111-111111111111';
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const SCHEMA_SQL = `
CREATE TYPE "AuditActorType" AS ENUM ('PLATFORM', 'TENANT', 'SYSTEM');
CREATE TABLE "PlatformUser" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "email" TEXT NOT NULL,
  "passwordHash" TEXT NOT NULL,
  "role" TEXT NOT NULL
);
CREATE TABLE "Tenant" ("id" TEXT NOT NULL PRIMARY KEY);
CREATE TABLE "AuditLog" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "actorType" "AuditActorType" NOT NULL,
  "actorId" TEXT REFERENCES "PlatformUser"("id") ON DELETE SET NULL,
  "tenantId" TEXT REFERENCES "Tenant"("id") ON DELETE SET NULL,
  "action" TEXT NOT NULL,
  "entity" TEXT NOT NULL,
  "entityId" TEXT,
  "before" JSONB,
  "after" JSONB,
  "ip" TEXT,
  "userAgent" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE "BlogCategory" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "nameEn" TEXT NOT NULL, "nameBn" TEXT NOT NULL,
  "descEn" TEXT, "descBn" TEXT,
  "slug" TEXT NOT NULL UNIQUE,
  "parentId" TEXT REFERENCES "BlogCategory"("id") ON DELETE SET NULL,
  "sortOrder" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE TABLE "BlogTag" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "nameEn" TEXT NOT NULL, "nameBn" TEXT NOT NULL,
  "slug" TEXT NOT NULL UNIQUE,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE TABLE "BlogPost" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "titleEn" TEXT NOT NULL, "titleBn" TEXT NOT NULL,
  "slug" TEXT NOT NULL,
  "excerptEn" TEXT, "excerptBn" TEXT,
  "contentEn" TEXT NOT NULL, "contentBn" TEXT NOT NULL DEFAULT '',
  "author" TEXT NOT NULL DEFAULT '',
  "categoryId" TEXT REFERENCES "BlogCategory"("id") ON DELETE SET NULL,
  "featuredImageUrl" TEXT, "videoUrl" TEXT,
  "galleryUrls" TEXT[] DEFAULT ARRAY[]::TEXT[],
  "thumbnailType" TEXT NOT NULL DEFAULT 'image',
  "thumbnailUrl" TEXT, "thumbnailVideoUrl" TEXT,
  "thumbnailAutoplay" BOOLEAN NOT NULL DEFAULT false,
  "videos" JSONB NOT NULL DEFAULT '[]',
  "galleryImages" JSONB NOT NULL DEFAULT '[]',
  "readTime" INTEGER,
  "status" TEXT NOT NULL DEFAULT 'draft',
  "publishedAt" TIMESTAMP(3),
  "seoTitleEn" TEXT, "seoTitleBn" TEXT, "seoDescEn" TEXT, "seoDescBn" TEXT,
  "canonicalUrl" TEXT, "deletedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE UNIQUE INDEX "BlogPost_slug_live_key"
  ON "BlogPost"("slug") WHERE "deletedAt" IS NULL;
CREATE TABLE "BlogPostTag" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "postId" TEXT NOT NULL REFERENCES "BlogPost"("id") ON DELETE CASCADE,
  "tagId" TEXT NOT NULL REFERENCES "BlogTag"("id") ON DELETE CASCADE,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE ("postId", "tagId")
);
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM platform_app;
GRANT USAGE ON SCHEMA public TO platform_app;
GRANT SELECT, INSERT, UPDATE, DELETE
  ON "BlogPost", "BlogCategory", "BlogTag", "BlogPostTag" TO platform_app;
GRANT INSERT ON "AuditLog" TO platform_app;
`;

let golden: GoldenDb;
let db: PlatformDatabaseService;
let owner: Client;

const ctx = (): PlatformContext =>
  mintOperatorContext({
    operatorId: OP,
    role: 'SUPERADMIN',
    purpose: WRITE_PURPOSE,
    operationClass: 'write',
  });

/** Run a write closure exactly as BlogService does (descriptor in-tx). */
function write<T>(
  fn: (tx: PlatformTx) => Promise<T>,
  audit: PlatformAuditDescriptor | ((result: T) => PlatformAuditDescriptor),
): Promise<T> {
  return db.withPlatform(ctx(), fn, { audit });
}

async function auditRows(): Promise<Array<Record<string, unknown>>> {
  const r = await owner.query(
    'SELECT "actorType" AS "actorType", "actorId" AS "actorId", ' +
      '"tenantId" AS "tenantId", action AS "action", entity AS "entity", ' +
      '"entityId" AS "entityId", before AS "before", after AS "after", ' +
      'ip AS "ip", "userAgent" AS "userAgent" FROM "AuditLog" ' +
      'ORDER BY "createdAt" ASC, action ASC',
  );
  return r.rows;
}

const POST_DATA: Record<string, unknown> = {
  titleEn: 'COD Guide',
  titleBn: 'সিওডি গাইড',
  excerptEn: 'Excerpt',
  excerptBn: null,
  contentEn: '<p>Hi</p>',
  contentBn: '',
  author: 'EcoMate',
  categoryId: 'cat-1',
  featuredImageUrl: 'https://example.com/cover.jpg',
  videoUrl: null,
  galleryUrls: ['https://example.com/a.jpg'],
  thumbnailType: 'image',
  thumbnailUrl: 'https://example.com/cover.jpg',
  thumbnailVideoUrl: null,
  thumbnailAutoplay: false,
  videos: [],
  galleryImages: [{ url: 'https://example.com/a.jpg' }],
  readTime: 3,
  status: 'published',
  publishedAt: new Date('2026-12-10T00:00:00.000Z'),
  seoTitleEn: null,
  seoTitleBn: null,
  seoDescEn: null,
  seoDescBn: null,
  canonicalUrl: null,
};

beforeAll(async () => {
  golden = await bootGoldenDb();
  // eslint-disable-next-line no-console
  console.log(
    `[golden-platform-p4a-blog] mode=${golden.mode} server=${golden.serverVersion}`,
  );
  owner = new Client({ connectionString: golden.ownerUrl });
  await owner.connect();
  await owner.query("SET TIME ZONE 'UTC'");
  await owner.query(SCHEMA_SQL);
  await owner.query(
    'INSERT INTO "PlatformUser" VALUES ($1, $2, $3, $4)',
    [OP, 'op@example.com', 'hash-SECRET', 'SUPERADMIN'],
  );
  const old = '2026-12-01T00:00:00.000';
  await owner.query(
    'INSERT INTO "BlogCategory" VALUES ($1,$2,$3,NULL,NULL,$4,NULL,1,$5,$5)',
    ['cat-1', 'Guides', 'গাইড', 'guides', old],
  );
  await owner.query(
    'INSERT INTO "BlogCategory" VALUES ($1,$2,$3,NULL,NULL,$4,$5,2,$6,$6)',
    ['cat-2', 'Child', 'শিশু', 'child', 'cat-1', old],
  );
  await owner.query(
    'INSERT INTO "BlogTag" VALUES ($1,$2,$3,$4,$5,$5)',
    ['tag-1', 'COD', 'সিওডি', 'cod', old],
  );
  await owner.query(
    'INSERT INTO "BlogTag" VALUES ($1,$2,$3,$4,$5,$5)',
    ['tag-2', 'POS', 'পস', 'pos', old],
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
    applicationName: 'ecomate-platform-golden-p4a-blog',
  };
  db = new PlatformDatabaseService({ config });
});

afterAll(async () => {
  await db?.onModuleDestroy().catch(() => undefined);
  await owner?.end().catch(() => undefined);
  await golden?.stop().catch(() => undefined);
});

let createdPostId = '';

describe('blog.writes post create/update/remove', () => {
  it('create: exact Prisma shape (generated fields normalised), one in-tx audit row, no secret', async () => {
    const input: CreateBlogPostWriteInput = {
      titleEn: 'COD Guide',
      categoryId: 'cat-1',
      tagIds: ['tag-1', 'tag-1'],
      data: POST_DATA,
    };
    const post = await write(
      (tx) => createBlogPost(tx, input),
      (created) => ({
        action: 'blog.post.create',
        entity: 'BlogPost',
        entityId: created.id,
        after: {
          slug: created.slug,
          status: created.status,
          titleEn: created.titleEn,
        },
      }),
    );
    createdPostId = post.id;
    expect(post.id).toMatch(UUID_RE);
    expect(post.createdAt).toBeInstanceOf(Date);
    expect(post.createdAt.getTime()).toBe(post.updatedAt.getTime());
    expect(post.tags).toHaveLength(1);
    expect(post.tags[0].id).toMatch(UUID_RE);
    const normalised = {
      ...post,
      id: '<uuid>',
      createdAt: '<now>',
      updatedAt: '<now>',
      tags: post.tags.map((link) => ({
        ...link,
        id: '<uuid>',
        postId: '<uuid>',
        createdAt: '<now>',
      })),
    };
    assertZeroDiff(
      'blog post create',
      {
        ...POST_DATA,
        id: '<uuid>',
        slug: 'cod-guide',
        deletedAt: null,
        createdAt: '<now>',
        updatedAt: '<now>',
        category: {
          id: 'cat-1',
          nameEn: 'Guides',
          nameBn: 'গাইড',
          descEn: null,
          descBn: null,
          slug: 'guides',
          parentId: null,
          sortOrder: 1,
          createdAt: new Date('2026-12-01T00:00:00.000Z'),
          updatedAt: new Date('2026-12-01T00:00:00.000Z'),
        },
        tags: [
          {
            id: '<uuid>',
            postId: '<uuid>',
            tagId: 'tag-1',
            createdAt: '<now>',
            tag: {
              id: 'tag-1',
              nameEn: 'COD',
              nameBn: 'সিওডি',
              slug: 'cod',
              createdAt: new Date('2026-12-01T00:00:00.000Z'),
              updatedAt: new Date('2026-12-01T00:00:00.000Z'),
            },
          },
        ],
      },
      normalised,
    );
    expect(JSON.stringify(post)).not.toContain('SECRET');
    const audits = await auditRows();
    expect(audits).toHaveLength(1);
    assertZeroDiff(
      'audit create',
      [
        {
          actorType: 'PLATFORM',
          actorId: OP,
          tenantId: null,
          action: 'blog.post.create',
          entity: 'BlogPost',
          entityId: createdPostId,
          before: null,
          after: { slug: 'cod-guide', status: 'published', titleEn: 'COD Guide' },
          ip: null,
          userAgent: null,
        },
      ],
      audits,
    );
  });

  it('explicit live-slug clash 409 and missing category/tag 400 write nothing, audit nothing', async () => {
    const audit = {
      action: 'blog.post.create',
      entity: 'BlogPost',
      entityId: null,
    };
    await expect(
      write(
        (tx) =>
          createBlogPost(tx, {
            slug: 'cod-guide',
            titleEn: 'Other',
            data: { ...POST_DATA, categoryId: null },
          }),
        audit,
      ),
    ).rejects.toThrow('A live blog post already uses this slug');
    await expect(
      write(
        (tx) =>
          createBlogPost(tx, {
            titleEn: 'Other',
            categoryId: 'missing',
            data: POST_DATA,
          }),
        audit,
      ),
    ).rejects.toThrow('Category not found');
    await expect(
      write(
        (tx) =>
          createBlogPost(tx, {
            titleEn: 'Other',
            tagIds: ['tag-9'],
            data: { ...POST_DATA, categoryId: null },
          }),
        audit,
      ),
    ).rejects.toThrow('Tag(s) not found: tag-9');
    expect(await auditRows()).toHaveLength(1);
    const count = await owner.query(
      'SELECT count(*)::text AS total FROM "BlogPost"',
    );
    expect(count.rows[0].total).toBe('1');
  });

  it('update: tag replacement, updatedAt bump, before/after audit', async () => {
    const beforeRow = await owner.query(
      'SELECT "updatedAt" AS "updatedAt" FROM "BlogPost" WHERE id = $1',
      [createdPostId],
    );
    const { post, before } = await write(
      (tx) =>
        updateBlogPost(tx, createdPostId, {
          titleEn: 'COD Guide v2',
          tagIds: ['tag-2'],
        } as never),
      (result) => ({
        action: 'blog.post.update',
        entity: 'BlogPost',
        entityId: createdPostId,
        before: result.before,
        after: {
          slug: result.post.slug,
          status: result.post.status,
          titleEn: result.post.titleEn,
        },
      }),
    );
    expect(before).toEqual({
      slug: 'cod-guide',
      status: 'published',
      titleEn: 'COD Guide',
    });
    expect(post.titleEn).toBe('COD Guide v2');
    expect(post.tags.map((link) => link.tagId)).toEqual(['tag-2']);
    expect(post.updatedAt.getTime()).toBeGreaterThanOrEqual(
      new Date(beforeRow.rows[0].updatedAt).getTime(),
    );
    const audits = await auditRows();
    expect(audits).toHaveLength(2);
    expect(audits[1].action).toBe('blog.post.update');
    expect(audits[1].before).toEqual(before);
    expect(audits[1].after).toEqual({
      slug: 'cod-guide',
      status: 'published',
      titleEn: 'COD Guide v2',
    });
  });

  it('remove soft-deletes, frees the slug for reuse, second remove 404s', async () => {
    const { before } = await write(
      (tx) => removeBlogPost(tx, createdPostId),
      (result) => ({
        action: 'blog.post.delete',
        entity: 'BlogPost',
        entityId: createdPostId,
        before: result.before,
      }),
    );
    expect(before.titleEn).toBe('COD Guide v2');
    const row = await owner.query(
      'SELECT "deletedAt" AS "deletedAt", "updatedAt" AS "updatedAt" ' +
        'FROM "BlogPost" WHERE id = $1',
      [createdPostId],
    );
    expect(row.rows[0].deletedAt).not.toBeNull();
    expect(new Date(row.rows[0].deletedAt).getTime()).toBe(
      new Date(row.rows[0].updatedAt).getTime(),
    );
    await expect(
      write((tx) => removeBlogPost(tx, createdPostId), {
        action: 'blog.post.delete',
        entity: 'BlogPost',
        entityId: createdPostId,
      }),
    ).rejects.toThrow('Blog post not found');
    // Slug reuse after soft delete (partial unique index semantics).
    const reused = await write(
      (tx) =>
        createBlogPost(tx, {
          slug: 'cod-guide',
          titleEn: 'COD Guide',
          data: { ...POST_DATA, categoryId: null },
        }),
      (created) => ({
        action: 'blog.post.create',
        entity: 'BlogPost',
        entityId: created.id,
        after: { slug: created.slug, status: created.status, titleEn: created.titleEn },
      }),
    );
    expect(reused.slug).toBe('cod-guide');
    expect(reused.id).not.toBe(createdPostId);
    createdPostId = reused.id;
  });

  it('partial unique index is the race backstop (23505 on duplicate live slug)', async () => {
    await expect(
      owner.query(
        'INSERT INTO "BlogPost" ("id", "titleEn", "titleBn", "slug", ' +
          '"contentEn", "updatedAt") VALUES ($1,$2,$3,$4,$5,now())',
        ['race-1', 'Race', 'রেস', 'cod-guide', '<p>x</p>'],
      ),
    ).rejects.toMatchObject({ code: '23505' });
  });
});

describe('blog.writes categories + tags', () => {
  it('category create/update (empty data bumps updatedAt)/delete with FK SetNull', async () => {
    const created = await write(
      (tx) =>
        createBlogCategory(tx, {
          nameEn: 'Handbooks',
          nameBn: 'হ্যান্ডবুক',
          parentId: 'cat-1',
        } as never),
      (row) => ({
        action: 'blog.category.create',
        entity: 'BlogCategory',
        entityId: row.id,
        after: { slug: row.slug, nameEn: row.nameEn },
      }),
    );
    expect(created.slug).toBe('handbooks');
    expect(created.createdAt.getTime()).toBe(created.updatedAt.getTime());

    await expect(
      write(
        (tx) =>
          createBlogCategory(tx, {
            nameEn: 'Guides',
            nameBn: 'গাইড',
            slug: 'guides',
          } as never),
        { action: 'blog.category.create', entity: 'BlogCategory', entityId: null },
      ),
    ).rejects.toThrow('A blog category already uses this slug');

    const { row: bumped } = await write(
      (tx) => updateBlogCategory(tx, 'cat-2', {} as never),
      (result) => ({
        action: 'blog.category.update',
        entity: 'BlogCategory',
        entityId: 'cat-2',
        before: result.before,
        after: { slug: result.row.slug, nameEn: result.row.nameEn },
      }),
    );
    expect(bumped.updatedAt.getTime()).toBeGreaterThan(
      new Date('2026-12-01T00:00:00.000Z').getTime(),
    );
    expect(bumped.createdAt.toISOString()).toBe('2026-12-01T00:00:00.000Z');

    // Deleting cat-1: child cat-2 + created category become roots.
    const { before } = await write(
      (tx) => deleteBlogCategory(tx, 'cat-1'),
      (result) => ({
        action: 'blog.category.delete',
        entity: 'BlogCategory',
        entityId: 'cat-1',
        before: result.before,
      }),
    );
    expect(before).toEqual({ slug: 'guides', nameEn: 'Guides' });
    const children = await owner.query(
      'SELECT id AS "id", "parentId" AS "parentId" FROM "BlogCategory" ORDER BY id',
    );
    expect(children.rows.every((r: any) => r.parentId === null)).toBe(true);
  });

  it('tag create/update/delete cascades post links', async () => {
    const created = await write(
      (tx) => createBlogTag(tx, { nameEn: 'Guides', nameBn: 'গাইড' } as never),
      (row) => ({
        action: 'blog.tag.create',
        entity: 'BlogTag',
        entityId: row.id,
        after: { slug: row.slug, nameEn: row.nameEn },
      }),
    );
    expect(created.slug).toBe('guides');
    const { row, before } = await write(
      (tx) => updateBlogTag(tx, created.id, { nameEn: 'Handbooks' } as never),
      (result) => ({
        action: 'blog.tag.update',
        entity: 'BlogTag',
        entityId: created.id,
        before: result.before,
        after: { slug: result.row.slug, nameEn: result.row.nameEn },
      }),
    );
    expect(row.nameEn).toBe('Handbooks');
    expect(before).toEqual({ slug: 'guides', nameEn: 'Guides' });

    // Attach tag-2 to the live post, then delete tag-2: link cascades.
    await write(
      (tx) => updateBlogPost(tx, createdPostId, { tagIds: ['tag-2'] } as never),
      (result) => ({
        action: 'blog.post.update',
        entity: 'BlogPost',
        entityId: createdPostId,
        before: result.before,
        after: { slug: result.post.slug, status: result.post.status, titleEn: result.post.titleEn },
      }),
    );
    await write((tx) => deleteBlogTag(tx, 'tag-2'), (result) => ({
      action: 'blog.tag.delete',
      entity: 'BlogTag',
      entityId: 'tag-2',
      before: result.before,
    }));
    const links = await owner.query(
      'SELECT count(*)::text AS total FROM "BlogPostTag" WHERE "tagId" = $1',
      ['tag-2'],
    );
    expect(links.rows[0].total).toBe('0');
  });
});

describe('D1 audit fail-closed + isolation', () => {
  it('audit insert failure rolls back the mutation (no post, no audit row)', async () => {
    const auditsBefore = (await auditRows()).length;
    await expect(
      write(
        (tx) =>
          createBlogPost(tx, {
            slug: 'audit-rollback',
            titleEn: 'Audit Rollback',
            data: { ...POST_DATA, categoryId: null },
          }),
        (created) => ({
          action: 'blog.post.create',
          entity: 'BlogPost',
          entityId: created.id,
          // Bogus tenant FK forces the in-tx AuditLog insert to fail.
          tenantId: '22222222-2222-4222-8222-222222222222',
          after: { slug: created.slug },
        }),
      ),
    ).rejects.toThrow();
    const posts = await owner.query(
      'SELECT count(*)::text AS total FROM "BlogPost" WHERE slug = $1',
      ['audit-rollback'],
    );
    expect(posts.rows[0].total).toBe('0');
    expect((await auditRows()).length).toBe(auditsBefore);
  });

  it('write without an audit descriptor never runs the closure', async () => {
    await expect(
      db.withPlatform(ctx(), (tx) => deleteBlogTag(tx, 'tag-1')),
    ).rejects.toThrow(/audit/i);
    const tag = await owner.query(
      'SELECT count(*)::text AS total FROM "BlogTag" WHERE id = $1',
      ['tag-1'],
    );
    expect(tag.rows[0].total).toBe('1');
  });

  it('platform_app cannot read PlatformUser secrets (42501); audit rows carry no secret', async () => {
    const app = new Client({ connectionString: golden.appUrl });
    await app.connect();
    try {
      await expect(
        app.query('SELECT "passwordHash" FROM "PlatformUser"'),
      ).rejects.toMatchObject({ code: '42501' });
      await expect(app.query('SELECT * FROM "AuditLog"')).rejects.toMatchObject({
        code: '42501',
      });
    } finally {
      await app.end().catch(() => undefined);
    }
    expect(JSON.stringify(await auditRows())).not.toContain('SECRET');
  });
});
