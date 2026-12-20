import type { PlatformTx } from '../database';
import {
  caseStudyExists,
  clientReviewById,
  clientReviewForUpdate,
  deleteClientReview,
  insertClientReview,
  listClientReviews,
  listPublishedClientReviews,
  updateClientReview,
} from './client-reviews.drizzle';

/**
 * Fake-tx spec for the client-reviews.reads closure (P2-C):
 * captures SQL + params and pins filter parity (invalid status
 * ignored, trimmed q, ILIKE escaping), pagination clamping,
 * published-only featured-first public list, and Date/Json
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
  id: 'review-1',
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
  caseStudyId: null,
  sortOrder: 0,
  isFeatured: true,
  status: 'published',
  sourceKey: null,
  thumbnailType: 'image',
  thumbnailUrl: null,
  thumbnailVideoUrl: null,
  thumbnailAutoplay: false,
  videos: '[]',
  galleryImages: [],
  createdAt: '2026-12-17 10:30:00.000',
  updatedAt: new Date('2026-12-17T11:00:00.000Z'),
};

describe('listPublishedClientReviews', () => {
  it('filters published only, featured first with id tiebreak', async () => {
    const { tx, calls } = fakeTx([[RAW]]);
    const rows = await listPublishedClientReviews(tx);
    expect(calls[0].text).toContain('FROM "ClientReview"');
    expect(calls[0].text).toContain("WHERE status = 'published'");
    expect(calls[0].text).toContain(
      'ORDER BY "isFeatured" DESC, "sortOrder" ASC, "createdAt" DESC, id DESC',
    );
    expect(calls[0].text).not.toMatch(/SELECT \*/);
    expect(rows[0].createdAt.toISOString()).toBe('2026-12-17T10:30:00.000Z');
    expect(rows[0].videos).toEqual([]);
    expect(rows[0].rating).toBe(5);
  });
});

describe('listClientReviews', () => {
  it('runs data + count on the same tx with clamped pagination', async () => {
    const { tx, calls } = fakeTx([[RAW], [{ total: '7' }]]);
    const result = await listClientReviews(tx, { page: 0, limit: 500 });
    expect(calls).toHaveLength(2);
    expect(calls[0].params).toEqual([100, 0]);
    expect(result.total).toBe(7);
  });

  it('ignores a status outside the allowlist (service parity)', async () => {
    const { tx, calls } = fakeTx([[], [{ total: '0' }]]);
    await listClientReviews(tx, { status: 'archived' });
    expect(calls[0].text).not.toContain('status = $');
    expect(calls[0].params).toEqual([50, 0]);
  });

  it('binds a valid status and an escaped q over name/company/role', async () => {
    const { tx, calls } = fakeTx([[], [{ total: '0' }]]);
    await listClientReviews(tx, { status: 'draft', q: ' 100% ' });
    expect(calls[0].text).toContain('status = $1');
    expect(calls[0].text).toContain('"reviewerName" ILIKE $2');
    expect(calls[0].text).toContain('"companyName" ILIKE $2');
    expect(calls[0].text).toContain('role ILIKE $2');
    expect(calls[0].params).toEqual(['draft', '%100\\%%', 50, 0]);
    expect(calls[1].params).toEqual(['draft', '%100\\%%']);
  });
});

describe('clientReviewById', () => {
  it('binds the id and returns null when absent', async () => {
    const { tx, calls } = fakeTx([[]]);
    await expect(clientReviewById(tx, 'nope')).resolves.toBeNull();
    expect(calls[0].text).toContain('WHERE id = $1 LIMIT 1');
    expect(calls[0].params).toEqual(['nope']);
  });
});

describe('client-reviews.writes (P4-B, flag OFF)', () => {
  it('insert: app uuid, json ::jsonb, AS-alias RETURNING; sourceKey not writable', async () => {
    const { tx, calls } = fakeTx([[RAW]]);
    await insertClientReview(tx, {
      reviewerName: 'Ayesha',
      metrics: [],
      caseStudyId: null,
    });
    expect(calls[0].text).toContain('INSERT INTO "ClientReview" AS cr');
    expect(calls[0].text).toContain('cr."sourceKey" AS "sourceKey"');
    expect(calls[0].text).not.toContain('("sourceKey"');
    expect(calls[0].params).toContain('[]');
    await expect(
      insertClientReview(tx, { sourceKey: 'testimonials:x' }),
    ).rejects.toThrow('Unknown ClientReview write field "sourceKey"');
  });

  it('forUpdate locks, caseStudyExists probes, update bumps updatedAt, delete', async () => {
    const { tx, calls } = fakeTx([[RAW], [{ id: 'case-1' }], [RAW], [{ id: 'review-1' }]]);
    await clientReviewForUpdate(tx, 'review-1');
    expect(calls[0].text).toContain('FOR UPDATE');
    await expect(caseStudyExists(tx, 'case-1')).resolves.toBe(true);
    expect(calls[1].text).toContain('FROM "CaseStudy" AS cs');
    await updateClientReview(tx, 'review-1', { status: 'published' });
    expect(calls[2].text).toContain(`"updatedAt" = (now() AT TIME ZONE 'UTC')`);
    await expect(deleteClientReview(tx, 'review-1')).resolves.toBe(true);
    expect(calls[3].text).toContain('DELETE FROM "ClientReview" AS cr');
  });

  it('23503 maps to P2003 (FK race)', async () => {
    const fkTx = {
      query: async () => {
        throw Object.assign(new Error('fk'), { code: '23503' });
      },
    } as unknown as PlatformTx;
    await expect(
      insertClientReview(fkTx, { caseStudyId: 'gone' }),
    ).rejects.toMatchObject({ code: 'P2003' });
  });
});
