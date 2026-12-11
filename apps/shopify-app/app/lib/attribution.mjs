// Attribution capture: fbp/fbc (Meta), ttclid (TikTok), gclid (Google),
// UTMs + ctx/session id. Captured on the storefront (theme extension, where
// cookies are readable), carried in cart attributes so Shopify copies them
// onto the order's note_attributes, and mirrored in the checkout extension.
// EcoMate order intake reading note_attributes is a tracked backend gap
// (docs/external-site-tracking-model.md implementation task) — attaching
// them durably on the Shopify order is what this app can guarantee today.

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
  return {
    _ecomate_attribution: JSON.stringify(clean),
    ...(clean.ctx_id ? { _ecomate_ctx_id: clean.ctx_id } : {}),
  };
}

/** Read attribution back from Shopify order note_attributes (webhook shape). */
export function attributionFromNoteAttributes(noteAttributes = []) {
  const map = {};
  for (const na of noteAttributes) {
    if (na?.name && typeof na.value === 'string') map[na.name] = na.value;
  }
  try {
    const parsed = map._ecomate_attribution ? JSON.parse(map._ecomate_attribution) : {};
    return sanitizeAttribution({ ...parsed, ctx_id: parsed.ctx_id ?? map._ecomate_ctx_id });
  } catch {
    return sanitizeAttribution({ ctx_id: map._ecomate_ctx_id });
  }
}

export function hasAttribution(attr) {
  return Object.keys(sanitizeAttribution(attr)).length > 0;
}
