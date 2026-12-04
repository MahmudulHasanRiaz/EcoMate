/**
 * Human-readable rendering of a synced field value for the overrides
 * queue. Never raw JSON: objects/arrays are summarised, HTML is
 * stripped, UUIDs/hashes (internal ids, not values a human can act on)
 * render as null so the UI shows its honest empty state.
 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HASH_RE = /^[0-9a-f]{32,}$/i;
const UUID_EMBEDDED_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const HASH_EMBEDDED_RE = /\b[0-9a-f]{32,}\b/gi;

/** Strip embedded internal identifiers from display text (exact-id
 * strings are nulled by the caller; ids inside a sentence must not
 * leak either). */
function stripIds(s: string): string {
  return s.replace(UUID_EMBEDDED_RE, '').replace(HASH_EMBEDDED_RE, '')
    .replace(/\(\s*\)/g, '').replace(/\s{2,}/g, ' ')
    .replace(/\s+([,.;:])/g, '$1').trim();
}

function humanizeKey(k: string): string {
  return k.replace(/_/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/^./, (c) => c.toUpperCase());
}
const MAX = 160;

function cleanText(s: string): string {
  return stripIds(s
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim());
}

function truncate(s: string): string {
  return s.length > MAX ? `${s.slice(0, MAX)}…` : s;
}

function summariseObject(obj: Record<string, unknown>): string | null {
  // Prefer identifying fields (variant rows, image rows, attribute rows).
  const pick = (...keys: string[]) => {
    for (const k of keys) {
      const v = obj[k];
      if (v !== null && v !== undefined && v !== '') return v;
    }
    return undefined;
  };
  const label = pick('name', 'title', 'label', 'sku', 'value', 'src', 'url');
  const price = pick('price', 'salePrice');
  if (label !== undefined && typeof label !== 'object') {
    const base = formatDisplayValue(label);
    if (!base) return null;
    return price !== undefined && String(price) !== base ? `${base} · ${price}` : base;
  }
  const parts: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    if (v === null || v === undefined || v === '') continue;
    if (Array.isArray(v)) {
      if (v.length) parts.push(`${humanizeKey(k)}: ${v.length} item${v.length === 1 ? '' : 's'}`);
    } else if (typeof v === 'object') {
      const inner = summariseObject(v as Record<string, unknown>);
      if (inner) parts.push(`${humanizeKey(k)}: ${inner}`);
    } else {
      // Route through formatDisplayValue so a JSON-stringified nested
      // value is summarised, never embedded raw after the key.
      const text = formatDisplayValue(v);
      if (text) parts.push(`${humanizeKey(k)}: ${text}`);
    }
    if (parts.length >= 4) break;
  }
  return parts.length ? parts.join(', ') : null;
}

export function formatDisplayValue(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v === 'boolean') return v ? 'Yes' : 'No';
  if (typeof v === 'number' || typeof v === 'bigint') return String(v);
  if (typeof v === 'string') {
    const raw = v.trim();
    if ((raw.startsWith('{') && raw.endsWith('}')) || (raw.startsWith('[') && raw.endsWith(']'))) {
      try { return formatDisplayValue(JSON.parse(raw)); } catch { return null; }
    }
    if (/^(true|false)$/i.test(raw)) return /^true$/i.test(raw) ? 'Yes' : 'No';
    const text = cleanText(v);
    if (!text || UUID_RE.test(text) || HASH_RE.test(text)) return null;
    return truncate(text);
  }
  if (Array.isArray(v)) {
    if (!v.length) return 'Empty list';
    const items = v
      .map((item) => formatDisplayValue(item))
      .filter((x): x is string => !!x);
    if (!items.length) return `${v.length} item${v.length === 1 ? '' : 's'}`;
    const shown = items.slice(0, 5).join('; ');
    return truncate(items.length > 5 ? `${shown}; +${items.length - 5} more` : shown);
  }
  if (typeof v === 'object') {
    const summary = summariseObject(v as Record<string, unknown>);
    return summary ? truncate(summary) : null;
  }
  return null;
}
