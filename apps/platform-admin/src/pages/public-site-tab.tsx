import { useEffect, useMemo, useState } from 'react';
import { errorMessage, readJson } from '../lib/api';
import {
  landingContentQueryString,
  type LandingLocale,
} from '../lib/landing-content';
import { PUBLIC_SITE_BN, PUBLIC_SITE_EN } from '../lib/public-site-strings';
import type { LandingContentRow, Page } from '../types';
import { ErrorNote, Skeleton } from '../components/ui';

type ApiFn = (path: string, init?: RequestInit) => Promise<Response>;

const PAGE_SIZE = 40;

/**
 * Public site editor: every string on every public page (home,
 * pricing, features, blog, docs, FAQ, contact, about, legal,
 * download, brand) in Bangla + English. Built-in defaults are
 * prefilled; saving stores only changed strings as overrides in the
 * publicSite landing-content section (one object row per locale).
 * Clearing a field back to the default removes its override.
 */
export function PublicSiteTab({
  api,
  onChanged,
  onError,
}: {
  api: ApiFn;
  onChanged: (message?: string) => void;
  onError: (message: string) => void;
}) {
  const [rows, setRows] = useState<LandingContentRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(0);
  const [edits, setEdits] = useState<Record<string, string>>({});

  const load = () => {
    setLoading(true);
    api(
      `/landing-content${landingContentQueryString({ section: 'publicSite', limit: 100 })}`,
    )
      .then((r) => readJson<Page<LandingContentRow>>(r))
      .then((result) => setRows(result.data))
      .catch((err) => onError(errorMessage(err)))
      .finally(() => setLoading(false));
  };
  useEffect(load, [api]); // eslint-disable-line react-hooks/exhaustive-deps

  const rowFor = (locale: LandingLocale) =>
    rows.find((r) => r.locale === locale && r.key === 'main');
  const overridesFor = (locale: LandingLocale): Record<string, string> => {
    const value = rowFor(locale)?.value;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (typeof v === 'string') out[k] = v;
    }
    return out;
  };
  const bnOverrides = useMemo(() => overridesFor('bn'), [rows]); // eslint-disable-line react-hooks/exhaustive-deps
  const enOverrides = useMemo(() => overridesFor('en'), [rows]); // eslint-disable-line react-hooks/exhaustive-deps

  const valueFor = (locale: LandingLocale, i: number) => {
    const key = `${locale}:s${i}`;
    if (key in edits) return edits[key];
    const overrides = locale === 'bn' ? bnOverrides : enOverrides;
    return overrides[`s${i}`] ?? (locale === 'bn' ? PUBLIC_SITE_BN[i] : PUBLIC_SITE_EN[i]);
  };

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const all = PUBLIC_SITE_BN.map((_, i) => i);
    if (!q) return all;
    return all.filter(
      (i) =>
        PUBLIC_SITE_BN[i].toLowerCase().includes(q) ||
        PUBLIC_SITE_EN[i].toLowerCase().includes(q) ||
        valueFor('bn', i).toLowerCase().includes(q) ||
        valueFor('en', i).toLowerCase().includes(q),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, edits, bnOverrides, enOverrides]);
  const pageCount = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const safePage = Math.min(page, pageCount - 1);
  const visible = filtered.slice(
    safePage * PAGE_SIZE,
    safePage * PAGE_SIZE + PAGE_SIZE,
  );
  const dirtyCount = Object.keys(edits).length;

  async function save() {
    setBusy(true);
    try {
      for (const locale of ['bn', 'en'] as const) {
        const defaults = locale === 'bn' ? PUBLIC_SITE_BN : PUBLIC_SITE_EN;
        const next: Record<string, string> = {};
        for (let i = 0; i < defaults.length; i++) {
          const v = valueFor(locale, i);
          if (v !== defaults[i]) next[`s${i}`] = v;
        }
        const row = rowFor(locale);
        if (row) {
          await api(`/landing-content/${row.id}`, {
            method: 'PATCH',
            body: JSON.stringify({
              expectedVersion: row.version,
              value: next,
              sortOrder: 0,
              isActive: true,
            }),
          }).then((r) => readJson(r));
        } else if (Object.keys(next).length > 0) {
          await api('/landing-content', {
            method: 'POST',
            body: JSON.stringify({
              section: 'publicSite',
              key: 'main',
              locale,
              value: next,
              sortOrder: 0,
              isActive: true,
            }),
          }).then((r) => readJson(r));
        }
      }
      setEdits({});
      onChanged('Public site copy saved.');
      load();
    } catch (err) {
      onError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function publish(locale: LandingLocale) {
    const row = rowFor(locale);
    if (!row || row.status !== 'draft') return;
    setBusy(true);
    try {
      await api(`/landing-content/${row.id}/publish`, {
        method: 'POST',
        body: JSON.stringify({}),
      }).then((r) => readJson(r));
      onChanged('Published — live on the public site now.');
      load();
    } catch (err) {
      onError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  if (loading && rows.length === 0) return <Skeleton />;

  return (
    <section className="card">
      <p className="muted-note">
        Every word on the public site — home, pricing, features, blog,
        documentation, FAQ, contact, about, legal, download and brand —
        in Bangla and English. Defaults are prefilled; only your changes
        are stored. Search to find a line, edit either language, then
        save and publish.
      </p>
      <div className="toolbar">
        <input
          type="search"
          value={query}
          placeholder="Search Bangla or English text…"
          aria-label="Search public site text"
          onChange={(e) => {
            setQuery(e.target.value);
            setPage(0);
          }}
          style={{ flex: 1, minWidth: 220 }}
        />
        <span className="muted-note">
          {filtered.length} lines · page {safePage + 1}/{pageCount}
        </span>
        <button
          type="button"
          className="button button--ghost"
          disabled={safePage === 0}
          onClick={() => setPage(safePage - 1)}
        >
          Previous
        </button>
        <button
          type="button"
          className="button button--ghost"
          disabled={safePage >= pageCount - 1}
          onClick={() => setPage(safePage + 1)}
        >
          Next
        </button>
        <button
          type="button"
          className="button button--accent"
          disabled={busy || dirtyCount === 0}
          onClick={() => void save()}
        >
          {busy ? 'Saving…' : `Save changes${dirtyCount ? ` (${dirtyCount})` : ''}`}
        </button>
        {(['bn', 'en'] as const).map((locale) =>
          rowFor(locale)?.status === 'draft' ? (
            <button
              key={locale}
              type="button"
              className="button"
              disabled={busy}
              onClick={() => void publish(locale)}
            >
              Publish {locale === 'bn' ? 'Bangla' : 'English'}
            </button>
          ) : null,
        )}
      </div>
      {visible.map((i) => (
        <div
          key={i}
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit,minmax(260px,1fr))',
            gap: 12,
            padding: '10px 0',
            borderTop: '1px solid var(--border, #e5e7eb)',
          }}
        >
          {(['bn', 'en'] as const).map((locale) => (
            <label key={locale}>
              {locale === 'bn' ? 'Bangla' : 'English'} · s{i}
              <textarea
                value={valueFor(locale, i)}
                rows={valueFor(locale, i).length > 90 ? 3 : 1}
                onChange={(e) =>
                  setEdits((cur) => ({
                    ...cur,
                    [`${locale}:s${i}`]: e.target.value,
                  }))
                }
              />
            </label>
          ))}
        </div>
      ))}
      {visible.length === 0 ? (
        <ErrorNote message="No lines match that search." />
      ) : null}
    </section>
  );
}
