import type { PlatformTx } from '../database';
import {
  caseStudyById,
  caseStudyBySlug,
  listCaseStudies,
  listPublishedCaseStudies,
} from './case-studies.drizzle';

/**
 * Fake-tx spec for the case-studies.reads closure (P2-C): captures
 * SQL + params and pins filter parity (trimmed q, ILIKE escaping),
 * pagination clamping, published-only public list, and Date/Json
 * mapping. Real-DB shape proof is the golden harness's job.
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

const RAW: Record<string, unknown> = {
  id: 'study-1',
  title: 'Dhaka Fashion',
  slug: 'dhaka-fashion',
  client: 'Fashion House',
  businessType: 'Fashion',
  problem: 'p',
  solution: 's',
  outcome: 'o',
  metrics: '[{"stat":"2x","label":"orders"}]',
  featuredImageUrl: null,
  videoUrl: null,
  websiteUrl: null,
  seoTitle: null,
  seoDescription: null,
  isPublished: true,
  thumbnailType: 'image',
  thumbnailUrl: null,
  thumbnailVideoUrl: null,
  thumbnailAutoplay: false,
  videos: [],
  galleryImages: [],
  // Naive UTC text: mapper must read it as UTC, never host-local.
  createdAt: '2026-12-17 10:30:00.000',
  updatedAt: new Date('2026-12-17T11:00:00.000Z'),
};

describe('listPublishedCaseStudies', () => {
  it('filters published only, Prisma order verbatim, maps dates/json', async () => {
    const { tx, calls } = fakeTx([[RAW]]);
    const rows = await listPublishedCaseStudies(tx);
    expect(calls).toHaveLength(1);
    expect(calls[0].text).toContain('FROM "CaseStudy"');
    expect(calls[0].text).toContain('WHERE "isPublished" = true');
    expect(calls[0].text).toContain('ORDER BY "createdAt" DESC, slug ASC');
    expect(calls[0].text).not.toMatch(/SELECT \*/);
    expect(calls[0].params).toEqual([]);
    expect(rows[0].createdAt.toISOString()).toBe('2026-12-17T10:30:00.000Z');
    expect(rows[0].metrics).toEqual([{ stat: '2x', label: 'orders' }]);
    // Prisma key order: createdAt/updatedAt before the media block.
    const keys = Object.keys(rows[0]);
    expect(keys.indexOf('createdAt')).toBeLessThan(
      keys.indexOf('thumbnailType'),
    );
  });
});

describe('caseStudyBySlug / caseStudyById', () => {
  it('binds the slug and returns null when absent', async () => {
    const { tx, calls } = fakeTx([[]]);
    await expect(caseStudyBySlug(tx, 'nope')).resolves.toBeNull();
    expect(calls[0].text).toContain('WHERE slug = $1 LIMIT 1');
    expect(calls[0].params).toEqual(['nope']);
  });

  it('returns an unpublished row as-is (caller owns the 404 rule)', async () => {
    const { tx } = fakeTx([[{ ...RAW, isPublished: false }]]);
    const row = await caseStudyBySlug(tx, 'dhaka-fashion');
    expect(row?.isPublished).toBe(false);
  });

  it('binds the id', async () => {
    const { tx, calls } = fakeTx([[RAW]]);
    const row = await caseStudyById(tx, 'study-1');
    expect(calls[0].params).toEqual(['study-1']);
    expect(row?.id).toBe('study-1');
  });
});

describe('listCaseStudies', () => {
  it('runs data + count on the same tx with clamped pagination', async () => {
    const { tx, calls } = fakeTx([[RAW], [{ total: '41' }]]);
    const result = await listCaseStudies(tx, { page: 3, limit: 500 });
    expect(calls).toHaveLength(2);
    expect(calls[0].params).toEqual([100, 200]);
    expect(calls[1].text).toContain('count(*)::text AS total');
    expect(calls[1].params).toEqual([]);
    expect(result.total).toBe(41);
  });

  it('escapes ILIKE wildcards and searches title/slug/client', async () => {
    const { tx, calls } = fakeTx([[], [{ total: '0' }]]);
    await listCaseStudies(tx, { q: '  50%_off\\ ' });
    expect(calls[0].text).toContain("title ILIKE $1 ESCAPE '\\'");
    expect(calls[0].text).toContain("slug ILIKE $1 ESCAPE '\\'");
    expect(calls[0].text).toContain("client ILIKE $1 ESCAPE '\\'");
    expect(calls[0].params[0]).toBe('%50\\%\\_off\\\\%');
    // Count reuses the same filter params.
    expect(calls[1].params).toEqual(['%50\\%\\_off\\\\%']);
    expect(calls[0].params.slice(1)).toEqual([50, 0]);
  });

  it('treats whitespace-only q as absent', async () => {
    const { tx, calls } = fakeTx([[], [{ total: '0' }]]);
    await listCaseStudies(tx, { q: '   ' });
    expect(calls[0].text).not.toContain('ILIKE');
    expect(calls[0].params).toEqual([50, 0]);
  });
});
