// Attribution capture: fbp/fbc (Meta), ttclid (TikTok), gclid (Google),
// UTMs + ctx/session id. Captured on the storefront (theme extension, where
// cookies are readable), carried in cart attributes so Shopify copies them
// onto the order's note_attributes, and mirrored in the checkout extension.
// EcoMate order intake (backend external-attribution.ts, verified on
// staging) reads note_attributes as SEPARATE entries named fbp/fbc/gclid/
// ctx_id/... (`_ecomate_` prefix stripped) — a single JSON blob is NOT
// parsed there. So cartAttributes emits one `_ecomate_<key>` attribute per
// identifier (what EcoMate freezes onto Order.attribution) plus the JSON
// blob this app itself reads back on orders/create.

export const ATTRIBUTION_KEYS = [
  'fbp', 'fbc', 'fbclid', 'ttclid', 'gclid', 'gbraid', 'wbraid',
  'utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term',
  'ctx_id', 'landing_url', 'referrer',
];

const MAX_LEN = 512;

export function sanitizeAttribution(raw = {}) {
  const out = {};
  for (const k of ATTRIBUTION_KEYS) {
    const v = raw?.[k];
    if (typeof v === 'string' && v.trim()) out[k] = v.trim().slice(0, MAX_LEN);
  }
  // Synthesise fbc from fbclid when the _fbc cookie is absent (Meta format).
  if (!out.fbc && out.fbclid) out.fbc = `fb.1.${Date.now()}.${out.fbclid}`;
  return out;
}

/** Parse attribution out of a URL query string (landing URL). */
export function attributionFromUrl(url) {
  try {
    const u = new URL(url);
    const raw = {};
    for (const k of ATTRIBUTION_KEYS) {
      const v = u.searchParams.get(k);
      if (v) raw[k] = v;
    }
    raw.landing_url = `${u.origin}${u.pathname}`;
    return sanitizeAttribution(raw);
  } catch {
    return {};
  }
}

/** First-touch wins for click ids/UTMs; fbp/fbc refresh to latest cookie. */
export function mergeAttribution(existing = {}, incoming = {}) {
  const out = { ...sanitizeAttribution(incoming), ...sanitizeAttribution(existing) };
  for (const k of ['fbp', 'fbc']) {
    if (incoming?.[k]) out[k] = String(incoming[k]).slice(0, MAX_LEN);
  }
  return sanitizeAttribution(out);
}

/** Cart attribute payload (Shopify copies cart attributes to order note_attributes). */
export function cartAttributes(attr) {
  const clean = sanitizeAttribution(attr);
  if (!Object.keys(clean).length) return {};
  const out = { _ecomate_attribution: JSON.stringify(clean) };
  // Per-key attributes: the shape EcoMate ingest actually reads.
  for (const [k, v] of Object.entries(clean)) out[`_ecomate_${k}`] = v;
  return out;
}

/** Read attribution back from Shopify order note_attributes (webhook shape). */
export function attributionFromNoteAttributes(noteAttributes = []) {
  const map = {};
  for (const na of noteAttributes) {
    if (na?.name && typeof na.value === 'string') map[na.name] = na.value;
  }
  const perKey = {};
  for (const k of ATTRIBUTION_KEYS) {
    if (map[`_ecomate_${k}`]) perKey[k] = map[`_ecomate_${k}`];
    else if (map[k]) perKey[k] = map[k];
  }
  try {
    const parsed = map._ecomate_attribution ? JSON.parse(map._ecomate_attribution) : {};
    return sanitizeAttribution({ ...perKey, ...parsed, ctx_id: parsed.ctx_id ?? perKey.ctx_id });
  } catch {
    return sanitizeAttribution(perKey);
  }
}

export function hasAttribution(attr) {
  return Object.keys(sanitizeAttribution(attr)).length > 0;
}
