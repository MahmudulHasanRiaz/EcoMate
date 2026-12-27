import type {
  LandingContentHealth,
  LandingContentRevision,
  LandingContentRow,
  Page,
} from '../types';
import {
  asArray,
  asBoolean,
  asNullableString,
  asNumber,
  asRecord,
  asString,
  listFrom,
  normalizePage,
} from './lane-a-guards';

/**
 * Lane A landing normalisation (2026-12-26 audit: Landing
 * black-screened). `lib/landing-content.ts` is another lane's file, so
 * the boundary guards for the landing page live here.
 *
 * Crash roots guarded: `result.data`/`result.meta.totalPages` in the
 * page-fetch loop, `health.totals.*` when only `sections` came back,
 * `groupLandingRows` sorting on `row.key.localeCompare` /
 * `row.sortOrder` when a row lacks key/sortOrder, revision lists that
 * arrive as an envelope, and `JSON.stringify(undefined).length` in the
 * revision preview.
 */

export function normalizeLandingRow(rowInput: unknown): LandingContentRow {
  const row = asRecord(rowInput);
  return {
    id: asString(row.id, ''),
    section: asString(row.section, ''),
    key: asString(row.key, ''),
    locale: asString(row.locale, 'en') || 'en',
    value: row.value,
    sortOrder: asNumber(row.sortOrder),
    isActive: asBoolean(row.isActive, true),
    status: row.status === 'draft' ? 'draft' : 'published',
    version: asNumber(row.version),
    createdAt: asString(row.createdAt, ''),
    updatedAt: asString(row.updatedAt, ''),
  };
}

export function normalizeLandingRowsPage(
  payload: unknown,
): Page<LandingContentRow> {
  return normalizePage(payload, (row) => normalizeLandingRow(row), [
    'rows',
    'content',
  ]);
}

export function normalizeLandingHealth(
  payload: unknown,
): LandingContentHealth {
  const raw = asRecord(asRecord(payload).data ?? payload);
  const totals = asRecord(raw.totals);
  // Rust legacy shape: sections is an object map
  // { hero: { total, active, published, locales: { en, bn } } }.
  const sectionRows: Record<string, unknown>[] = Array.isArray(raw.sections)
    ? listFrom(raw.sections)
    : Object.entries(asRecord(raw.sections)).map(([section, value]) => ({
        section,
        ...asRecord(value),
      }));
  const sections = sectionRows.map((row) => {
    const total = asNumber(row.total);
    const published = asNumber(row.published);
    const locales = asRecord(row.locales);
    return {
      section: asString(row.section, ''),
      total,
      published,
      draft: asNumber(row.draft, Math.max(0, total - published)),
      missingEn: asNumber(
        row.missingEn,
        locales.en === undefined ? 0 : Math.max(0, total - asNumber(locales.en)),
      ),
      missingBn: asNumber(
        row.missingBn,
        locales.bn === undefined ? 0 : Math.max(0, total - asNumber(locales.bn)),
      ),
    };
  });
  const sum = (key: 'total' | 'published' | 'draft' | 'missingEn' | 'missingBn') =>
    sections.reduce((acc, section) => acc + section[key], 0);
  return {
    sections,
    // Totals are the sum of the section rows the editor shows; a
    // server totals block of 0 above a populated editor (cycle-16)
    // must not win. Server totals only fill in with no sections.
    totals: sections.length > 0
      ? {
          total: sum('total'),
          published: sum('published'),
          draft: sum('draft'),
          missingEn: sum('missingEn'),
          missingBn: sum('missingBn'),
        }
      : {
          total: asNumber(totals.total),
          published: asNumber(totals.published),
          draft: asNumber(totals.draft),
          missingEn: asNumber(totals.missingEn),
          missingBn: asNumber(totals.missingBn),
        },
  };
}

export function normalizeLandingRevisions(
  payload: unknown,
): LandingContentRevision[] {
  return listFrom(payload, ['revisions']).map((row) => ({
    id: asString(row.id, ''),
    landingContentId: asString(row.landingContentId, ''),
    version: asNumber(row.version),
    value: row.value,
    actorId: asNullableString(row.actorId),
    note: asNullableString(row.note),
    createdAt: asString(row.createdAt, ''),
  }));
}

/** One-line revision preview; undefined/function values must not throw. */
export function previewRevisionValue(value: unknown): string {
  let text: string;
  if (typeof value === 'string') {
    text = value;
  } else if (value === null || value === undefined) {
    text = '—';
  } else {
    try {
      text = JSON.stringify(value) ?? '—';
    } catch {
      text = String(value);
    }
  }
  return text.length > 120 ? `${text.slice(0, 120)}…` : text;
}

/** changedKeys from a 409 body, whatever shape it arrived in. */
export function conflictChangedKeys(body: unknown): string[] {
  return asArray(asRecord(body).changedKeys)
    .map((key) => asString(key, ''))
    .filter(Boolean);
}
