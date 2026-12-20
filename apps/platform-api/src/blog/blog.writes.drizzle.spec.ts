import type { PlatformTx } from '../database';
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
} from './blog.writes.drizzle';

/**
 * Fake-tx spec for the blog.writes closure (P4-A): captures SQL +
 * params and pins validation order/messages, slug semantics,
 * P2002/P2025-shaped errors, updatedAt binding, AS-alias RETURNING
 * lists and whitelist-only dynamic SETs. Real-DB shape + audit
 * rollback proof is the golden harness's job
 * (test/golden/platform-p4a-blog.golden.spec.ts).
 */

interface CapturedCall {
  text: string;
  params: unknown[];
}

type Response =
  | Array<Record<string, unknown>>
  | ((call: CapturedCall) => Array<Record<string, unknown>>);

function fakeTx(responses: Response[]) {
  const calls: CapturedCall[] = [];
  const queue = [...responses];
  const tx = {
    query: async (text: string, params: readonly unknown[] = []) => {
      const call = { text, params: [...params] };
      calls.push(call);
      const next = queue.shift() ?? [];
      return typeof next === 'function' ? next(call) : next;
    },
  };
  return { tx: tx as unknown as PlatformTx, calls };
}

const RAW_CATEGORY: Record<string, unknown> = {
  id: 'cat-1',
  nameEn: 'Guides',
  nameBn: 'গাইড',
  descEn: null,
  descBn: null,
  slug: 'guides',
  parentId: null,
  sortOrder: 0,
  createdAt: '2026-12-01 00:00:00.000',
  updatedAt: '2026-12-01 00:00:00.000',
};

const RAW_TAG: Record<string, unknown> = {
  id: 'tag-1',
  nameEn: 'COD',
  nameBn: 'সিওডি',
  slug: 'cod',
  createdAt: '2026-12-01 00:00:00.000',
  updatedAt: '2026-12-01 00:00:00.000',
};

const RAW_POST: Record<string, unknown> = {
  id: 'post-1',
  titleEn: 'Hello',
  titleBn: 'হ্যালো',
  slug: 'hello',
  excerptEn: null,
  excerptBn: null,
  contentEn: '<p>x</p>',
  contentBn: '',
  author: '',
  categoryId: null,
  featuredImageUrl: null,
  videoUrl: null,
  galleryUrls: [],
  thumbnailType: 'image',
  thumbnailUrl: null,
  thumbnailVideoUrl: null,
  thumbnailAutoplay: false,
  videos: [],
  galleryImages: [],
  readTime: 1,
  status: 'draft',
  publishedAt: null,
  seoTitleEn: null,
  seoTitleBn: null,
  seoDescEn: null,
  seoDescBn: null,
  canonicalUrl: null,
  deletedAt: null,
  createdAt: '2026-12-17 09:00:00.000',
  updatedAt: '2026-12-17 09:00:00.000',
  cat_id: null,
  cat_nameEn: null,
  cat_nameBn: null,
  cat_descEn: null,
  cat_descBn: null,
  cat_slug: null,
  cat_parentId: null,
  cat_sortOrder: null,
  cat_createdAt: null,
  cat_updatedAt: null,
};

const CREATE_DATA: Record<string, unknown> = {
  titleEn: 'Hello',
  titleBn: 'হ্যালো',
  excerptEn: null,
  excerptBn: null,
  contentEn: '<p>x</p>',
  contentBn: '',
  author: '',
  categoryId: null,
  featuredImageUrl: null,
  videoUrl: null,
  galleryUrls: ['https://example.com/a.jpg'],
  thumbnailType: 'image',
  thumbnailUrl: null,
  thumbnailVideoUrl: null,
  thumbnailAutoplay: false,
  videos: [{ url: 'https://example.com/v.mp4' }],
  galleryImages: [],
  readTime: 1,
  status: 'published',
  publishedAt: new Date('2026-12-17T10:00:00.000Z'),
  seoTitleEn: null,
  seoTitleBn: null,
  seoDescEn: null,
  seoDescBn: null,
  canonicalUrl: null,
};

describe('createBlogPost', () => {
  it('auto-slug probes live posts, inserts with bound wall-times, links tags, re-reads', async () => {
    const { tx, calls } = fakeTx([
      [{ id: 'tag-1' }], // assertTagsExist
      [{ id: 'other' }], // slug 'hello' taken
      [], // slug 'hello-2' free
      [{ id: 'post-1' }], // insert
      [], // tag links
      [RAW_POST], // re-read
      [], // attachTags
    ]);
    const post = await createBlogPost(tx, {
      titleEn: 'Hello',
      tagIds: ['tag-1', 'tag-1'],
      data: CREATE_DATA,
    });
    expect(post.id).toBe('post-1');
    expect(calls[1].text).toContain('"deletedAt" IS NULL');
    expect(calls[1].params).toEqual(['hello']);
    expect(calls[2].params).toEqual(['hello-2']);
    const insert = calls[3];
    expect(insert.text).toContain('INSERT INTO "BlogPost"');
    expect(insert.text).toContain('::jsonb');
    expect(insert.text).toContain('::text[]');
    expect(insert.text).toContain('RETURNING id AS "id"');
    expect(insert.params[1]).toBe('hello-2');
    // publishedAt bound as wall-time text, Z stripped.
    expect(insert.params).toContain('2026-12-17T10:00:00.000');
    // createdAt === updatedAt (one now), wall-time text.
    const n = insert.params.length;
    expect(insert.params[n - 1]).toBe(insert.params[n - 2]);
    expect(String(insert.params[n - 1])).not.toContain('Z');
    // videos bound as JSON text.
    expect(insert.params).toContain('[{"url":"https://example.com/v.mp4"}]');
    expect(calls[4].text).toContain('INSERT INTO "BlogPostTag"');
    expect(calls[4].params).toContain('tag-1');
  });

  it('explicit slug clash is a 409 before any insert; missing category/tag are 400s in order', async () => {
    const clash = fakeTx([[{ id: 'other' }]]);
    await expect(
      createBlogPost(clash.tx, {
        slug: 'hello',
        titleEn: 'Hello',
        data: CREATE_DATA,
      }),
    ).rejects.toThrow('A live blog post already uses this slug');
    expect(clash.calls).toHaveLength(1);

    const noCat = fakeTx([[]]);
    await expect(
      createBlogPost(noCat.tx, {
        titleEn: 'Hello',
        categoryId: 'missing',
        data: CREATE_DATA,
      }),
    ).rejects.toThrow('Category not found');

    const noTag = fakeTx([[{ id: 'tag-1' }]]);
    await expect(
      createBlogPost(noTag.tx, {
        titleEn: 'Hello',
        tagIds: ['tag-1', 'tag-2'],
        data: CREATE_DATA,
      }),
    ).rejects.toThrow('Tag(s) not found: tag-2');
  });

  it('23505 from the insert is rethrown P2002-shaped (service maps to 409)', async () => {
    const tx = {
      query: async (text: string) => {
        if (text.startsWith('INSERT INTO "BlogPost"')) {
          const err = new Error('duplicate key') as Error & {
            code: string;
            constraint: string;
          };
          err.code = '23505';
          err.constraint = 'BlogPost_slug_live_key';
          throw err;
        }
        return [];
      },
    } as unknown as PlatformTx;
    await expect(
      createBlogPost(tx, { slug: 'hello', titleEn: 'Hello', data: CREATE_DATA }),
    ).rejects.toMatchObject({
      code: 'P2002',
      meta: { target: 'BlogPost_slug_live_key' },
    });
  });
});

describe('updateBlogPost', () => {
  it('404s missing/deleted, derives readTime + publish stamp, replaces tags, bumps updatedAt', async () => {
    const missing = fakeTx([[]]);
    await expect(updateBlogPost(missing.tx, 'x', {})).rejects.toThrow(
      'Blog post not found',
    );
    const deleted = fakeTx([
      [{ ...RAW_POST, deletedAt: '2026-12-17 10:00:00.000' }],
    ]);
    await expect(updateBlogPost(deleted.tx, 'post-1', {})).rejects.toThrow(
      'Blog post not found',
    );

    const { tx, calls } = fakeTx([
      [RAW_POST], // existing
      [], // existing attachTags
      [{ id: 'tag-1' }], // assertTagsExist
      [{ id: 'post-1' }], // update
      [], // delete links
      [], // insert links
      [{ ...RAW_POST, status: 'published' }], // re-read
      [], // attachTags
    ]);
    const { post, before } = await updateBlogPost(tx, 'post-1', {
      status: 'published',
      contentEn: '<p>new content here</p>',
      tagIds: ['tag-1'],
    });
    expect(before).toEqual({ slug: 'hello', status: 'draft', titleEn: 'Hello' });
    expect(post.status).toBe('published');
    const update = calls[3];
    expect(update.text).toContain('UPDATE "BlogPost" SET');
    expect(update.text).toContain('"updatedAt" = $');
    expect(update.text).toContain('RETURNING id AS "id"');
    // publish stamp + readTime re-derived are bound params.
    expect(update.params).toContain('published');
    expect(update.params).toContain(1);
    expect(calls[4].text).toContain('DELETE FROM "BlogPostTag"');
  });

  it('scheduled without a date is a 400; slug clash excludes self', async () => {
    const sched = fakeTx([[RAW_POST]]);
    await expect(
      updateBlogPost(sched.tx, 'post-1', { status: 'scheduled' }),
    ).rejects.toThrow('A scheduled post needs a publish date (publishedAt)');

    const clash = fakeTx([[RAW_POST], [], [{ id: 'other' }]]);
    await expect(
      updateBlogPost(clash.tx, 'post-1', { slug: 'taken' }),
    ).rejects.toThrow('A live blog post already uses this slug');
    expect(clash.calls[2].text).toContain('id <> $2');
    expect(clash.calls[2].params).toEqual(['taken', 'post-1']);
  });

  it('0-row update after existence check is P2025-shaped', async () => {
    const { tx } = fakeTx([[RAW_POST], [], []]);
    await expect(updateBlogPost(tx, 'post-1', { titleEn: 'N' })).rejects.toMatchObject(
      { code: 'P2025' },
    );
  });
});

describe('removeBlogPost', () => {
  it('soft-deletes with deletedAt + updatedAt bound to the same now', async () => {
    const { tx, calls } = fakeTx([
      [{ slug: 'hello', status: 'draft', titleEn: 'Hello', deletedAt: null }],
      [{ id: 'post-1' }],
    ]);
    const { before } = await removeBlogPost(tx, 'post-1');
    expect(before).toEqual({ slug: 'hello', status: 'draft', titleEn: 'Hello' });
    expect(calls[1].text).toContain('"deletedAt" = $1::timestamp');
    expect(calls[1].params[0]).toBe(calls[1].params[1]);
    expect(calls[1].params[2]).toBe('post-1');
  });

  it('404s missing and already-deleted', async () => {
    await expect(removeBlogPost(fakeTx([[]]).tx, 'x')).rejects.toThrow(
      'Blog post not found',
    );
    await expect(
      removeBlogPost(
        fakeTx([
          [{ slug: 'h', status: 'draft', titleEn: 'H', deletedAt: new Date() }],
        ]).tx,
        'post-1',
      ),
    ).rejects.toThrow('Blog post not found');
  });
});

describe('categories', () => {
  it('create: auto-slug, AS-aliased RETURNING, Prisma shape + Date mapping', async () => {
    const { tx, calls } = fakeTx([[], [RAW_CATEGORY]]);
    const row = await createBlogCategory(tx, {
      nameEn: 'Guides',
      nameBn: 'গাইড',
    } as never);
    expect(row.slug).toBe('guides');
    expect(row.createdAt.toISOString()).toBe('2026-12-01T00:00:00.000Z');
    expect(calls[1].text).toContain('("createdAt" AT TIME ZONE \'UTC\') AS "createdAt"');
    expect(calls[1].params).toContain('guides');
  });

  it('create: explicit slug clash 409, missing parent 400', async () => {
    await expect(
      createBlogCategory(fakeTx([[{ id: 'c' }]]).tx, {
        nameEn: 'G',
        nameBn: 'গ',
        slug: 'guides',
      } as never),
    ).rejects.toThrow('A blog category already uses this slug');
    await expect(
      createBlogCategory(fakeTx([[]]).tx, {
        nameEn: 'G',
        nameBn: 'গ',
        parentId: 'missing',
      } as never),
    ).rejects.toThrow('Category not found');
  });

  it('update: self-parent and descendant cycle are 400s; whitelist SET + updatedAt', async () => {
    await expect(
      updateBlogCategory(fakeTx([[RAW_CATEGORY]]).tx, 'cat-1', {
        parentId: 'cat-1',
      } as never),
    ).rejects.toThrow('A category cannot be its own parent');

    const cycle = fakeTx([
      [RAW_CATEGORY], // existing
      [{ id: 'cat-2' }], // assert parent exists
      [{ parentId: 'cat-1' }], // walk: cat-2's parent is cat-1 -> cycle
    ]);
    await expect(
      updateBlogCategory(cycle.tx, 'cat-1', { parentId: 'cat-2' } as never),
    ).rejects.toThrow('A category cannot move under one of its own descendants');

    const { tx, calls } = fakeTx([
      [RAW_CATEGORY],
      [{ ...RAW_CATEGORY, nameEn: 'Handbooks' }],
    ]);
    const { row, before } = await updateBlogCategory(tx, 'cat-1', {
      nameEn: 'Handbooks',
    } as never);
    expect(row.nameEn).toBe('Handbooks');
    expect(before).toEqual({ slug: 'guides', nameEn: 'Guides' });
    expect(calls[1].text).toContain('"nameEn" = $1');
    expect(calls[1].text).toContain('"updatedAt" = $2::timestamp');
    expect(calls[1].text).not.toContain('"slug" =');
  });

  it('delete: 404 missing, returns before', async () => {
    await expect(deleteBlogCategory(fakeTx([[]]).tx, 'x')).rejects.toThrow(
      'Blog category not found',
    );
    const { tx, calls } = fakeTx([[RAW_CATEGORY], [{ id: 'cat-1' }]]);
    const { before } = await deleteBlogCategory(tx, 'cat-1');
    expect(before).toEqual({ slug: 'guides', nameEn: 'Guides' });
    expect(calls[1].text).toContain('DELETE FROM "BlogCategory"');
  });
});

describe('tags', () => {
  it('create/update/delete shapes, slug clash 409, 404s', async () => {
    const created = fakeTx([[], [RAW_TAG]]);
    const row = await createBlogTag(created.tx, {
      nameEn: 'COD',
      nameBn: 'সিওডি',
    } as never);
    expect(row.slug).toBe('cod');
    expect(created.calls[1].text).toContain('AS "updatedAt"');

    await expect(
      createBlogTag(fakeTx([[{ id: 't' }]]).tx, {
        nameEn: 'COD',
        nameBn: 'সিওডি',
        slug: 'cod',
      } as never),
    ).rejects.toThrow('A blog tag already uses this slug');

    const { tx, calls } = fakeTx([[RAW_TAG], [{ ...RAW_TAG, nameEn: 'Cash' }]]);
    const updated = await updateBlogTag(tx, 'tag-1', { nameEn: 'Cash' } as never);
    expect(updated.row.nameEn).toBe('Cash');
    expect(updated.before).toEqual({ slug: 'cod', nameEn: 'COD' });
    expect(calls[1].text).toContain('"updatedAt" = $2::timestamp');

    await expect(updateBlogTag(fakeTx([[]]).tx, 'x', {} as never)).rejects.toThrow(
      'Blog tag not found',
    );
    await expect(deleteBlogTag(fakeTx([[]]).tx, 'x')).rejects.toThrow(
      'Blog tag not found',
    );
    const del = fakeTx([[RAW_TAG], [{ id: 'tag-1' }]]);
    expect((await deleteBlogTag(del.tx, 'tag-1')).before).toEqual({
      slug: 'cod',
      nameEn: 'COD',
    });
  });

  it('23503 is rethrown P2003-shaped', async () => {
    const tx = {
      query: async () => {
        const err = new Error('fk') as Error & { code: string };
        err.code = '23503';
        throw err;
      },
    } as unknown as PlatformTx;
    await expect(deleteBlogTag(tx, 'tag-1')).rejects.toMatchObject({
      code: 'P2003',
    });
  });
});
