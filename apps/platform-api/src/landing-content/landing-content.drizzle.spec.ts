import type { PlatformTx } from '../database';
import {
  deleteLandingContent,
  insertLandingContent,
  insertLandingRevision,
  landingContentForUpdate,
  landingHealthRows,
  landingRevisionById,
  landingRevisions,
  landingRevisionValueAtVersion,
  listLandingContent,
  publicLandingRows,
  publicLegalRows,
  updateLandingContent,
} from './landing-content.drizzle';

/**
 * Fake-tx spec for the landing-content.reads closure (P2-C):
 * captures SQL + params and pins the draft live-copy probe
 * (DISTINCT ON, skipped when no drafts), allowlist-ignored list
 * filters, pagination clamping, revision existence short-circuit,
 * and Date/Json mapping. Grouping/health aggregation stays in the
 * service spec. Real-DB shape proof is the golden harness's job.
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
  id: 'row-1',
  section: 'hero',
  key: 'headlinePart1',
  locale: 'en',
  value: 'Welcome',
  sortOrder: 0,
  isActive: true,
  status: 'published',
  version: 3,
  createdAt: '2026-12-17 10:30:00.000',
  updatedAt: new Date('2026-12-17T11:00:00.000Z'),
};

describe('publicLandingRows', () => {
  it('fetches active rows in Prisma order; no probe without drafts', async () => {
    const { tx, calls } = fakeTx([[RAW]]);
    const { rows, liveValueById } = await publicLandingRows(tx);
    expect(calls).toHaveLength(1);
    expect(calls[0].text).toContain('FROM "LandingContent"');
    expect(calls[0].text).toContain('WHERE "isActive" = true');
    expect(calls[0].text).toContain(
      'ORDER BY locale ASC, section ASC, "sortOrder" ASC, key ASC, id ASC',
    );
    expect(calls[0].text).not.toMatch(/SELECT \*/);
    expect(rows[0].createdAt.toISOString()).toBe('2026-12-17T10:30:00.000Z');
    expect(liveValueById.size).toBe(0);
  });

  it('probes newest revision per draft row via DISTINCT ON', async () => {
    const draft = { ...RAW, id: 'row-2', status: 'draft' };
    const { tx, calls } = fakeTx([
      [RAW, draft],
      [{ landingContentId: 'row-2', value: '{"a":1}' }],
    ]);
    const { liveValueById } = await publicLandingRows(tx);
    expect(calls).toHaveLength(2);
    expect(calls[1].text).toContain('DISTINCT ON ("landingContentId")');
    expect(calls[1].text).toContain(
      'ORDER BY "landingContentId" ASC, version DESC, "createdAt" DESC, id DESC',
    );
    expect(calls[1].params).toEqual(['row-2']);
    expect(liveValueById.get('row-2')).toEqual({ a: 1 });
  });
});

describe('publicLegalRows', () => {
  it('binds section/locale and maps updatedAt to a Date', async () => {
    const legal = {
      id: 'row-9',
      key: 'block-1',
      value: { heading: 'H', body: 'B' },
      status: 'published',
      updatedAt: '2026-12-17 09:00:00.000',
    };
    const { tx, calls } = fakeTx([[legal]]);
    const { rows, liveValueById } = await publicLegalRows(
      tx,
      'legal.privacy',
      'bn',
    );
    expect(calls).toHaveLength(1);
    expect(calls[0].params).toEqual(['legal.privacy', 'bn']);
    expect(calls[0].text).toContain('"isActive" = true');
    expect(rows[0].updatedAt.toISOString()).toBe('2026-12-17T09:00:00.000Z');
    expect(liveValueById.size).toBe(0);
  });
});

describe('landingHealthRows', () => {
  it('selects only the aggregation subset', async () => {
    const { tx, calls } = fakeTx([
      [
        {
          section: 'hero',
          key: 'headlinePart1',
          locale: 'en',
          isActive: true,
          status: 'published',
        },
      ],
    ]);
    const rows = await landingHealthRows(tx);
    expect(calls[0].text).toContain(
      'SELECT section, key, locale, "isActive", status',
    );
    expect(rows).toHaveLength(1);
  });
});

describe('listLandingContent', () => {
  it('ignores section/locale outside the allowlists (service parity)', async () => {
    const { tx, calls } = fakeTx([[], [{ total: '0' }]]);
    await listLandingContent(tx, { section: 'nope', locale: 'fr' });
    expect(calls[0].text).not.toContain('section = $');
    expect(calls[0].params).toEqual([50, 0]);
  });

  it('binds valid section/locale, data + count on the same tx', async () => {
    const { tx, calls } = fakeTx([[RAW], [{ total: '12' }]]);
    const result = await listLandingContent(tx, {
      page: 2,
      limit: 500,
      section: 'faq',
      locale: 'bn',
    });
    expect(calls[0].params).toEqual(['faq', 'bn', 100, 100]);
    expect(calls[1].params).toEqual(['faq', 'bn']);
    expect(result.total).toBe(12);
    expect(result.data[0].value).toBe('Welcome');
  });
});

describe('landingRevisions', () => {
  it('short-circuits when the row does not exist', async () => {
    const { tx, calls } = fakeTx([[]]);
    const result = await landingRevisions(tx, 'missing');
    expect(result).toEqual({ exists: false, revisions: [] });
    expect(calls).toHaveLength(1);
  });

  it('returns revision rows newest first when the row exists', async () => {
    const revision = {
      id: 'rev-1',
      landingContentId: 'row-1',
      version: 2,
      value: { a: 1 },
      actorId: null,
      note: null,
      createdAt: '2026-12-17 08:00:00.000',
    };
    const { tx, calls } = fakeTx([[{ id: 'row-1' }], [revision]]);
    const result = await landingRevisions(tx, 'row-1');
    expect(calls[1].text).toContain('FROM "LandingContentRevision"');
    expect(calls[1].text).toContain(
      'ORDER BY "createdAt" DESC, version DESC, id DESC',
    );
    expect(result.exists).toBe(true);
    expect(result.revisions[0].createdAt.toISOString()).toBe(
      '2026-12-17T08:00:00.000Z',
    );
  });
});

describe('landing.writes (P4-B, flag OFF)', () => {
  const REV = {
    id: 'rev-1',
    landingContentId: 'row-1',
    version: 3,
    value: { text: 'Live' },
    actorId: null,
    note: null,
    createdAt: '2026-12-17 10:30:00.000',
  };

  it('insert: app uuid, value ::jsonb (string value stays a JSON string)', async () => {
    const { tx, calls } = fakeTx([[RAW]]);
    await insertLandingContent(tx, {
      section: 'hero',
      key: 'headlinePart1',
      locale: 'en',
      value: 'Welcome',
      status: 'draft',
      version: 1,
    });
    expect(calls[0].text).toContain('INSERT INTO "LandingContent" AS lc');
    expect(calls[0].text).toContain('lc."key" AS "key"');
    expect(calls[0].params).toContain('"Welcome"');
  });

  it('forUpdate locks; update bumps updatedAt; delete; revision probe/insert/byId', async () => {
    const { tx, calls } = fakeTx([
      [RAW],
      [RAW],
      [{ value: '{"text":"Live"}' }],
      [REV],
      [REV],
      [{ id: 'row-1' }],
    ]);
    await landingContentForUpdate(tx, 'row-1');
    expect(calls[0].text).toContain('FOR UPDATE');
    await updateLandingContent(tx, 'row-1', { status: 'published' });
    expect(calls[1].text).toContain(`"updatedAt" = (now() AT TIME ZONE 'UTC')`);
    await expect(
      landingRevisionValueAtVersion(tx, 'row-1', 3),
    ).resolves.toEqual({ value: { text: 'Live' } });
    expect(calls[2].text).toContain('ORDER BY lr."createdAt" DESC, lr.id DESC');
    const rev = await insertLandingRevision(tx, {
      landingContentId: 'row-1',
      version: 3,
      value: { text: 'Live' },
      actorId: 'actor-1',
    });
    expect(calls[3].text).toContain('INSERT INTO "LandingContentRevision" AS lr');
    expect(rev.createdAt.toISOString()).toBe('2026-12-17T10:30:00.000Z');
    await landingRevisionById(tx, 'rev-1');
    await expect(deleteLandingContent(tx, 'row-1')).resolves.toBe(true);
  });

  it('23505 maps to P2002; unknown field throws', async () => {
    const dupTx = {
      query: async () => {
        throw Object.assign(new Error('dup'), { code: '23505' });
      },
    } as unknown as PlatformTx;
    await expect(
      insertLandingContent(dupTx, { section: 'hero' }),
    ).rejects.toMatchObject({ code: 'P2002' });
    const { tx } = fakeTx([]);
    await expect(insertLandingContent(tx, { nope: 1 })).rejects.toThrow(
      'Unknown LandingContent write field "nope"',
    );
  });
});
