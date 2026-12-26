/**
 * Lane A (P0 crashes, 2026-12-26 audit) — defensive data-boundary
 * primitives shared by the console pages that black-screened.
 *
 * Root cause class: pages cast API JSON straight to a TypeScript type
 * (`readJson<Page<Lead>>`) and then dereferenced nested fields during
 * render (`data.meta.total`, `dashboard.alerts.length`,
 * `overview.revenue.byCurrency`, `formatStatus(item.status)`).
 * TypeScript types are erased at runtime, so any shape drift from the
 * Rust backend (missing/null/renamed field, numeric string, bare array
 * instead of an envelope) threw during render and — with only a
 * shell-less root errorComponent — took the whole console down.
 *
 * Every normaliser built on these helpers must therefore accept
 * `unknown` and never throw: malformed payloads degrade to empty
 * lists / zeroed figures / placeholder labels, never to a crash.
 */

export type RawRecord = Record<string, unknown>;

export function asRecord(value: unknown): RawRecord {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as RawRecord)
    : {};
}

export function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/** First present (non-null/undefined) value among alias keys. */
export function pick(raw: RawRecord, keys: string[]): unknown {
  for (const key of keys) {
    if (raw[key] !== undefined && raw[key] !== null) return raw[key];
  }
  return undefined;
}

/** String field; numbers/booleans stringify, objects fall back. */
export function asString(value: unknown, fallback = ''): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'boolean') return String(value);
  return fallback;
}

export function asOptionalString(value: unknown): string | undefined {
  const text = asString(value, '');
  return text.length > 0 ? text : undefined;
}

export function asNullableString(value: unknown): string | null {
  return asOptionalString(value) ?? null;
}

/** Finite number; numeric strings coerce (Rust/JSON money-as-string). */
export function asNumber(value: unknown, fallback = 0): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

export function asNullableNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export function asBoolean(value: unknown, fallback = false): boolean {
  if (typeof value === 'boolean') return value;
  if (value === 'true' || value === 1) return true;
  if (value === 'false' || value === 0) return false;
  return fallback;
}

/**
 * Unwrap a list payload in any envelope the backends have used:
 * bare array, `{ data }`, `{ items }`, `{ results }`, or a named key
 * (`{ conversations }`, `{ groups }`, …). Non-object rows are dropped
 * by returning records only — a stray `null` row must not crash a map.
 */
export function listFrom(payload: unknown, namedKeys: string[] = []): RawRecord[] {
  if (Array.isArray(payload)) {
    return payload.filter(
      (row): row is RawRecord =>
        Boolean(row) && typeof row === 'object' && !Array.isArray(row),
    );
  }
  const raw = asRecord(payload);
  for (const key of [...namedKeys, 'data', 'items', 'results']) {
    if (Array.isArray(raw[key])) return listFrom(raw[key]);
  }
  return [];
}

export interface NormalizedPage<T> {
  data: T[];
  meta: { page: number; limit: number; total: number; totalPages: number };
}

/**
 * Normalise a paged list (`{ data, meta }`, `{ items, total }`, bare
 * array, `{ data: { data, meta } }`) into the console `Page<T>` shape.
 * Meta is derived from the rows when absent so `meta.total` etc. can
 * never be undefined in render.
 */
export function normalizePage<T>(
  payload: unknown,
  mapItem: (row: RawRecord) => T,
  namedKeys: string[] = [],
): NormalizedPage<T> {
  let raw = asRecord(payload);
  // One level of `{ data: { data, meta } }` wrapping.
  if (!Array.isArray(payload) && !Array.isArray(raw.data) && !Array.isArray(raw.items)) {
    const nested = asRecord(raw.data);
    if (Array.isArray(nested.data) || Array.isArray(nested.items)) raw = nested;
  }
  const rows = listFrom(Array.isArray(payload) ? payload : raw, namedKeys);
  const data = rows.map(mapItem);
  const metaRaw = asRecord(pick(raw, ['meta', 'pagination']));
  const limit = Math.max(
    1,
    Math.trunc(asNumber(pick(metaRaw, ['limit', 'pageSize', 'perPage']) ?? raw.limit, data.length || 20)),
  );
  const total = Math.max(
    data.length,
    Math.trunc(asNumber(pick(metaRaw, ['total', 'totalCount', 'count']) ?? raw.total, data.length)),
  );
  const page = Math.max(1, Math.trunc(asNumber(metaRaw.page ?? raw.page, 1)));
  const totalPages = Math.max(
    1,
    Math.trunc(
      asNumber(
        pick(metaRaw, ['totalPages', 'pages']) ?? raw.totalPages,
        Math.ceil(total / limit) || 1,
      ),
    ),
  );
  return { data, meta: { page, limit, total, totalPages } };
}

const ACRONYMS: Record<string, string> = {
  id: 'ID',
  url: 'URL',
  api: 'API',
  sms: 'SMS',
  otp: 'OTP',
  mfa: 'MFA',
  hr: 'HR',
  ga4: 'GA4',
  ip: 'IP',
  ui: 'UI',
  pos: 'POS',
  cod: 'COD',
  vat: 'VAT',
  bdt: 'BDT',
  whatsapp: 'WhatsApp',
  tiktok: 'TikTok',
};

function titleWord(word: string): string {
  const lower = word.toLowerCase();
  return ACRONYMS[lower] ?? lower.charAt(0).toUpperCase() + lower.slice(1);
}

/**
 * Human label for a raw internal key — audit/activity actions
 * (`users.create` → "Users · Create"), feature keys
 * (`gateway_bkash` → "Gateway Bkash"), entity names
 * (`PlatformUser` → "Platform user"), statuses (`PAST_DUE` → "Past due").
 * Unknown/empty input degrades to "Unknown", never throws.
 */
export function humanizeKey(value: unknown, fallback = 'Unknown'): string {
  const text = asString(value, '').trim();
  if (!text) return fallback;
  const segments = text.split(/[.:/]+/).filter(Boolean);
  const labelled = segments.map((segment) => {
    const words = segment
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
      .split(/[\s_-]+/)
      .filter(Boolean)
      .map(titleWord);
    return words.join(' ');
  });
  return labelled.filter(Boolean).join(' · ') || fallback;
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: unknown): boolean {
  return typeof value === 'string' && UUID_RE.test(value.trim());
}

/** Short, non-wrapping id chip text: `3f9a1c2e…` for a UUID. */
export function shortId(value: unknown): string {
  const text = asString(value, '').trim();
  if (!text) return '—';
  if (isUuid(text)) return `${text.slice(0, 8)}…`;
  return text.length > 14 ? `${text.slice(0, 13)}…` : text;
}

/**
 * Recorded-by / actor label: a real name (or email) when the payload
 * carries one, otherwise a short-id chip instead of a raw UUID wall.
 */
export function actorLabel(actor: {
  name?: unknown;
  email?: unknown;
  id?: unknown;
  actorType?: unknown;
}): string {
  const name = asOptionalString(actor.name);
  if (name) return name;
  const email = asOptionalString(actor.email);
  if (email) return email;
  const id = asOptionalString(actor.id);
  if (id) return shortId(id);
  const type = asOptionalString(actor.actorType);
  if (type && type.toLowerCase() !== 'user') return humanizeKey(type, 'System');
  return 'System';
}
