import { describe, expect, it } from 'vitest';
import {
  conflictChangedKeys,
  normalizeLandingHealth,
  normalizeLandingRevisions,
  normalizeLandingRowsPage,
  previewRevisionValue,
} from './lane-a-landing';

describe('landing normalisation (black-screen roots)', () => {
  it('rows page: missing meta / null key / string sortOrder', () => {
    const page = normalizeLandingRowsPage({
      items: [{ id: 'r1', key: null, sortOrder: '3', status: 'weird' }],
    });
    expect(page.data[0]).toMatchObject({ key: '', sortOrder: 3, status: 'published' });
    expect(page.meta.totalPages).toBe(1);
    expect(normalizeLandingRowsPage(null).data).toEqual([]);
  });

  it('health: sections without totals derives totals', () => {
    const health = normalizeLandingHealth({
      sections: [{ section: 'hero', total: 2, published: 1, draft: 1, missingEn: 0, missingBn: 1 }],
    });
    expect(health.totals).toEqual({
      total: 2, published: 1, draft: 1, missingEn: 0, missingBn: 1,
    });
    expect(normalizeLandingHealth(null).totals.total).toBe(0);
  });

  it('revisions envelope + preview of undefined never throws', () => {
    expect(normalizeLandingRevisions({ revisions: [{ id: 'v1' }] })).toHaveLength(1);
    expect(normalizeLandingRevisions(null)).toEqual([]);
    expect(previewRevisionValue(undefined)).toBe('—');
    expect(previewRevisionValue(null)).toBe('—');
    expect(conflictChangedKeys({ changedKeys: 'title' })).toEqual([]);
    expect(conflictChangedKeys(null)).toEqual([]);
  });
});

describe('landing health Rust contract', () => {
  it('object-map sections with locales', () => {
    const result = normalizeLandingHealth({
      sections: {
        hero: { total: 4, active: 3, published: 3, locales: { en: 4, bn: 2 } },
      },
      total: 4,
    });
    expect(result.sections).toEqual([
      { section: 'hero', total: 4, published: 3, draft: 1, missingEn: 0, missingBn: 2 },
    ]);
    expect(result.totals.total).toBe(4);
  });
});
