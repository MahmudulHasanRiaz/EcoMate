import { useEffect, useMemo, useState } from 'react';
import { errorMessage, readJson } from '../lib/api';
import {
  landingContentQueryString,
  type LandingLocale,
} from '../lib/landing-content';
import { PUBLIC_SITE_BN, PUBLIC_SITE_EN } from '../lib/public-site-strings';
import type { LandingContentRow, Page } from '../types';
import { ErrorNote, Skeleton } from '../components/ui';
import { MediaPicker } from '../components/media-picker';
import { resolveAbsoluteMediaUrl } from '../lib/media';

type ApiFn = (path: string, init?: RequestInit) => Promise<Response>;

const PAGE_SIZE = 40;

type LogoItem = { name: string; logoUrl: string; order: number; enabled: boolean };
type LogoLists = { clients: LogoItem[]; couriers: LogoItem[]; tracking: LogoItem[] };
const EMPTY_LOGOS: LogoLists = { clients: [], couriers: [], tracking: [] };
/** Real courier logo assets already in the repo — offered as a
 *  one-click console preset; nothing renders until saved+published. */
const COURIER_PRESET: LogoItem[] = [
  { name: 'Steadfast', logoUrl: '/public-site/couriers/steadfast.png', order: 1, enabled: true },
  { name: 'Pathao Courier', logoUrl: '/public-site/couriers/pathao.png', order: 2, enabled: true },
  { name: 'RedX', logoUrl: '/public-site/couriers/redx.webp', order: 3, enabled: true },
  { name: 'Carrybee', logoUrl: '/public-site/couriers/carrybee.jpg', order: 4, enabled: true },
];
function parseLogos(value: unknown): LogoLists {
  const out: LogoLists = { clients: [], couriers: [], tracking: [] };
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
  for (const group of ['clients', 'couriers', 'tracking'] as const) {
    const raw = (value as Record<string, unknown>)[group];
    if (!Array.isArray(raw)) continue;
    out[group] = raw
      .filter((it): it is Record<string, unknown> => !!it && typeof it === 'object')
      .map((it, i) => ({
        name: typeof it.name === 'string' ? it.name : '',
        logoUrl: typeof it.logoUrl === 'string' ? it.logoUrl : '',
        order: typeof it.order === 'number' ? it.order : i + 1,
        enabled: it.enabled !== false,
      }));
  }
  return out;
}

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
  const [logos, setLogos] = useState<LogoLists | null>(null);
  const [logosDirty, setLogosDirty] = useState(false);
  const [pickerFor, setPickerFor] = useState<{ group: keyof LogoLists; index: number } | null>(null);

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
  const savedLogos = useMemo(() => {
    for (const locale of ['bn', 'en'] as const) {
      const value = rowFor(locale)?.value;
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        const raw = (value as Record<string, unknown>).logos;
        if (raw) return parseLogos(raw);
      }
    }
    return EMPTY_LOGOS;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows]);
  const currentLogos = logos ?? savedLogos;
  const dirtyCount = Object.keys(edits).length + (logosDirty ? 1 : 0);

  async function save() {
    setBusy(true);
    try {
      for (const locale of ['bn', 'en'] as const) {
        const defaults = locale === 'bn' ? PUBLIC_SITE_BN : PUBLIC_SITE_EN;
        const next: Record<string, unknown> = {};
        const existing = rowFor(locale)?.value;
        if (existing && typeof existing === 'object' && !Array.isArray(existing)) {
          for (const [k, v] of Object.entries(existing as Record<string, unknown>)) {
            if (!/^s\d+$/.test(k)) next[k] = v;
          }
        }
        if (logosDirty || 'logos' in next) next.logos = currentLogos;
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
      setEdits({}); setLogos(null); setLogosDirty(false);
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

      <div style={{ borderTop: '1px solid var(--border, #e5e7eb)', padding: '14px 0' }}>
        <h3 style={{ margin: '0 0 6px' }}>Logo lists (client / courier / tracking)</h3>
        <p className="muted-note">
          Only logos configured here are shown on the public site — an
          empty list hides its section. Upload or pick a logo, set the
          name, order and on/off, then save and publish.
        </p>
        {(['clients', 'couriers', 'tracking'] as const).map((group) => (
          <div key={group} style={{ marginTop: 12 }}>
            <strong style={{ textTransform: 'capitalize' }}>{group} logos</strong>
            {currentLogos[group].map((item, index) => (
              <div key={index} style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginTop: 8 }}>
                {item.logoUrl ? <img src={item.logoUrl} alt={item.name} style={{ height: 28, maxWidth: 110, objectFit: 'contain', background: '#fff', borderRadius: 4, padding: 2 }} /> : null}
                <input aria-label={`${group} logo name`} placeholder="Name" value={item.name} onChange={(e) => { const next = structuredClone(currentLogos); next[group][index].name = e.target.value; setLogos(next); setLogosDirty(true); }} />
                <input aria-label={`${group} logo URL`} placeholder="Logo URL (upload or paste)" value={item.logoUrl} style={{ flex: 1, minWidth: 200 }} onChange={(e) => { const next = structuredClone(currentLogos); next[group][index].logoUrl = e.target.value; setLogos(next); setLogosDirty(true); }} />
                <button type="button" className="button button--ghost" onClick={() => setPickerFor({ group, index })}>Upload / pick logo</button>
                <input aria-label={`${group} logo order`} type="number" value={item.order} style={{ width: 70 }} onChange={(e) => { const next = structuredClone(currentLogos); next[group][index].order = Number(e.target.value) || 0; setLogos(next); setLogosDirty(true); }} />
                <label><input type="checkbox" checked={item.enabled} onChange={(e) => { const next = structuredClone(currentLogos); next[group][index].enabled = e.target.checked; setLogos(next); setLogosDirty(true); }} /> On</label>
                <button type="button" className="button button--ghost" onClick={() => { const next = structuredClone(currentLogos); next[group].splice(index, 1); setLogos(next); setLogosDirty(true); }}>Remove</button>
              </div>
            ))}
            <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
              <button type="button" className="button" onClick={() => { const next = structuredClone(currentLogos); next[group].push({ name: '', logoUrl: '', order: next[group].length + 1, enabled: true }); setLogos(next); setLogosDirty(true); }}>Add {group} logo</button>
              {group === 'couriers' ? (
                <button type="button" className="button button--ghost" onClick={() => { const next = structuredClone(currentLogos); next.couriers = COURIER_PRESET; setLogos(next); setLogosDirty(true); }}>Use real courier logos (Steadfast / Pathao / RedX / Carrybee)</button>
              ) : null}
            </div>
          </div>
        ))}
      </div>
      <MediaPicker
        open={pickerFor !== null}
        onClose={() => setPickerFor(null)}
        kinds={['image']}
        title="Pick a logo"
        folder="landing"
        onSelect={(asset) => {
          if (!pickerFor) return;
          const next = structuredClone(currentLogos);
          next[pickerFor.group][pickerFor.index].logoUrl = resolveAbsoluteMediaUrl(asset.contentUrl);
          setLogos(next); setLogosDirty(true); setPickerFor(null);
        }}
      />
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
