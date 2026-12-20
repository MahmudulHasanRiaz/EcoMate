import type { PlatformTx } from '../database';
import {
  blogPostById,
  listBlogCategories,
  listBlogPosts,
  listBlogTags,
  listPublicBlogCategories,
  listPublicBlogPosts,
  publicBlogPostBySlug,
} from './blog.drizzle';

/**
 * Fake-tx spec for the blog.reads closure (P2-C): captures SQL +
 * params and pins visibility parity (live + effectively published,
 * wall-time cutoff), filter semantics (invalid status ignored,
 * includeDeleted string rule, ILIKE escaping, EXISTS relation
 * filters), tag-link attachment in one query, _count shapes, and
 * Date/Json mapping. Real-DB shape proof is the golden harness's
 * job.
 */

interface CapturedCall {
  text: string;
  params: unknown[];
}

function fakeTx(responses: Array<Array<Record<string, unknown>>>) {
  const calls: CapturedCall[] = [];
  const queue = [...responses];
  const tx = {
    query: async (text: string, params: readonly unknown[] = []) => {
      calls.push({ text, params: [...params] });
      return queue.shift() ?? [];
    },
  };
  return { tx: tx as unknown as PlatformTx, calls };
}

const NOW = new Date('2026-12-17T12:00:00.000Z');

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
  categoryId: 'cat-1',
  featuredImageUrl: null,
  videoUrl: null,
  galleryUrls: ['https://example.com/a.jpg'],
  thumbnailType: 'image',
  thumbnailUrl: null,
  thumbnailVideoUrl: null,
  thumbnailAutoplay: false,
  videos: [],
  galleryImages: '[]',
  readTime: 1,
  status: 'published',
  publishedAt: '2026-12-17 10:00:00.000',
  seoTitleEn: null,
  seoTitleBn: null,
  seoDescEn: null,
  seoDescBn: null,
  canonicalUrl: null,
  deletedAt: null,
  createdAt: '2026-12-17 09:00:00.000',
  updatedAt: new Date('2026-12-17T11:00:00.000Z'),
  cat_id: 'cat-1',
  cat_nameEn: 'Guides',
  cat_nameBn: 'গাইড',
  cat_descEn: null,
  cat_descBn: null,
  cat_slug: 'guides',
  cat_parentId: null,
  cat_sortOrder: 0,
  cat_createdAt: '2026-12-01 00:00:00.000',
  cat_updatedAt: '2026-12-01 00:00:00.000',
};

const RAW_LINK: Record<string, unknown> = {
  link_id: 'link-1',
  link_postId: 'post-1',
  link_tagId: 'tag-1',
  link_createdAt: '2026-12-17 09:30:00.000',
  tag_id: 'tag-1',
  tag_nameEn: 'POS',
  tag_nameBn: 'পস',
  tag_slug: 'pos',
  tag_createdAt: '2026-12-01 00:00:00.000',
  tag_updatedAt: '2026-12-01 00:00:00.000',
};

describe('listPublicBlogPosts', () => {
  it('applies visibility with a wall-time cutoff, data+count+tags one tx', async () => {
    const { tx, calls } = fakeTx([[RAW_POST], [{ total: '3' }], [RAW_LINK]]);
    const result = await listPublicBlogPosts(tx, { now: NOW });
    expect(calls).toHaveLength(3);
    expect(calls[0].text).toContain('p."deletedAt" IS NULL');
    expect(calls[0].text).toContain("p.status = 'published'");
    expect(calls[0].text).toContain(
      `p.status = 'scheduled' AND p."publishedAt" <= $1`,
    );
    // Z stripped: wall-time vs timestamp(3), session-TZ proof.
    expect(calls[0].params[0]).toBe('2026-12-17T12:00:00.000');
    expect(calls[0].text).toContain(
      'ORDER BY p."publishedAt" DESC NULLS LAST, p."createdAt" DESC, p.id DESC',
    );
    expect(calls[0].text).not.toMatch(/SELECT \*/);
    expect(calls[1].params).toEqual(['2026-12-17T12:00:00.000']);
    expect(calls[2].text).toContain('FROM "BlogPostTag" pt');
    expect(calls[2].params).toEqual(['post-1']);
    expect(result.total).toBe(3);
    expect(result.data[0].category?.slug).toBe('guides');
    expect(result.data[0].tags[0].tag.slug).toBe('pos');
    expect(result.data[0].publishedAt?.toISOString()).toBe(
      '2026-12-17T10:00:00.000Z',
    );
    expect(result.data[0].galleryImages).toEqual([]);
    expect(result.data[0].galleryUrls).toEqual([
      'https://example.com/a.jpg',
    ]);
  });

  it('binds category/tag slug EXISTS filters and escaped search', async () => {
    const { tx, calls } = fakeTx([[], [{ total: '0' }]]);
    await listPublicBlogPosts(tx, {
      now: NOW,
      category: 'guides',
      tag: 'pos',
      search: ' 50% ',
      page: 2,
      limit: 500,
    });
    expect(calls).toHaveLength(2); // empty page: no tag query
    expect(calls[0].text).toContain('fc.slug = $2');
    expect(calls[0].text).toContain('tg.slug = $3');
    expect(calls[0].text).toContain('p."excerptBn" ILIKE $4');
    expect(calls[0].params).toEqual([
      '2026-12-17T12:00:00.000',
      'guides',
      'pos',
      '%50\\%%',
      100,
      100,
    ]);
  });

  it('maps a missing category to null and no tags to []', async () => {
    const raw = {
      ...RAW_POST,
      categoryId: null,
      cat_id: null,
      cat_nameEn: null,
      cat_nameBn: null,
      cat_slug: null,
      cat_parentId: null,
      cat_sortOrder: null,
      cat_createdAt: null,
      cat_updatedAt: null,
    };
    const { tx } = fakeTx([[raw], [{ total: '1' }], []]);
    const result = await listPublicBlogPosts(tx, { now: NOW });
    expect(result.data[0].category).toBeNull();
    expect(result.data[0].tags).toEqual([]);
  });
});

describe('publicBlogPostBySlug', () => {
  it('binds slug then cutoff; null when not visible/absent', async () => {
    const { tx, calls } = fakeTx([[]]);
    await expect(publicBlogPostBySlug(tx, 'hello', NOW)).resolves.toBeNull();
    expect(calls[0].params).toEqual(['hello', '2026-12-17T12:00:00.000']);
    expect(calls[0].text).toContain('p.slug = $1');
  });
});

describe('listPublicBlogCategories', () => {
  it('counts visible posts only, one cutoff param reused', async () => {
    const { tx, calls } = fakeTx([
      [
        {
          id: 'cat-1',
          nameEn: 'Guides',
          nameBn: 'গাইড',
          slug: 'guides',
          parentId: null,
          sortOrder: 0,
          postCount: '4',
        },
      ],
    ]);
    const rows = await listPublicBlogCategories(tx, NOW);
    expect(calls[0].params).toEqual(['2026-12-17T12:00:00.000']);
    expect(calls[0].text).toContain('count(*)::text');
    expect(calls[0].text).toContain('EXISTS (SELECT 1 FROM "BlogPost" p');
    expect(rows[0].postCount).toBe(4);
  });
});

describe('listBlogPosts (admin)', () => {
  it('hides deleted by default and ignores invalid status', async () => {
    const { tx, calls } = fakeTx([[], [{ total: '0' }]]);
    await listBlogPosts(tx, { status: 'bogus' });
    expect(calls[0].text).toContain('p."deletedAt" IS NULL');
    expect(calls[0].text).not.toContain('p.status = $');
    expect(calls[0].params).toEqual([50, 0]);
  });

  it('includeDeleted only for the exact string true; binds filters', async () => {
    const { tx, calls } = fakeTx([[], [{ total: '0' }]]);
    await listBlogPosts(tx, {
      includeDeleted: 'true',
      status: 'draft',
      categoryId: 'cat-1',
      tagId: 'tag-1',
      search: 'hello',
    });
    expect(calls[0].text).not.toContain('p."deletedAt" IS NULL');
    expect(calls[0].text).toContain('p.status = $1');
    expect(calls[0].text).toContain('p."categoryId" = $2');
    expect(calls[0].text).toContain('ft."tagId" = $3');
    expect(calls[0].text).toContain('p.slug ILIKE $4');
    expect(calls[0].text).toContain('ORDER BY p."updatedAt" DESC, p.id DESC');
    expect(calls[0].params).toEqual([
      'draft',
      'cat-1',
      'tag-1',
      '%hello%',
      50,
      0,
    ]);
  });

  it("includeDeleted='1' still hides deleted (service parity)", async () => {
    const { tx, calls } = fakeTx([[], [{ total: '0' }]]);
    await listBlogPosts(tx, { includeDeleted: '1' });
    expect(calls[0].text).toContain('p."deletedAt" IS NULL');
  });
});

describe('blogPostById', () => {
  it('returns the post with category + tags, null when absent', async () => {
    const { tx, calls } = fakeTx([[RAW_POST], [RAW_LINK]]);
    const post = await blogPostById(tx, 'post-1');
    expect(calls[0].params).toEqual(['post-1']);
    expect(post?.tags[0].tag.nameEn).toBe('POS');

    const empty = fakeTx([[]]);
    await expect(blogPostById(empty.tx, 'nope')).resolves.toBeNull();
    expect(empty.calls).toHaveLength(1);
  });
});

describe('listBlogCategories / listBlogTags', () => {
  it('categories carry live-post _count in Prisma include shape', async () => {
    const { tx, calls } = fakeTx([
      [
        {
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
          postCount: '2',
        },
      ],
    ]);
    const rows = await listBlogCategories(tx);
    expect(calls[0].text).toContain('p."deletedAt" IS NULL');
    expect(calls[0].text).toContain(
      'ORDER BY c."sortOrder" ASC, c."nameEn" ASC, c.id ASC',
    );
    expect(rows[0]._count).toEqual({ posts: 2 });
    expect(rows[0].createdAt.toISOString()).toBe('2026-12-01T00:00:00.000Z');
  });

  it('tags carry live-post _count in Prisma include shape', async () => {
    const { tx, calls } = fakeTx([
      [
        {
          id: 'tag-1',
          nameEn: 'POS',
          nameBn: 'পস',
          slug: 'pos',
          createdAt: '2026-12-01 00:00:00.000',
          updatedAt: '2026-12-01 00:00:00.000',
          postCount: '5',
        },
      ],
    ]);
    const rows = await listBlogTags(tx);
    expect(calls[0].text).toContain('JOIN "BlogPost" p');
    expect(calls[0].text).toContain('ORDER BY t."nameEn" ASC, t.id ASC');
    expect(rows[0]._count).toEqual({ posts: 5 });
  });
});
