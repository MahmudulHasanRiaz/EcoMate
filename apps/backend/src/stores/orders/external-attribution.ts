/**
 * External-site attribution intake (docs/external-site-tracking-model.md §3).
 *
 * The connected site (Woo companion plugin / Shopify app / custom bridge)
 * captures fbp/fbc/ttclid/gclid/UTM/session at checkout and sends them WITH
 * the order; EcoMate freezes them on Order.attribution so the EcoMate-sent
 * Purchase keeps full match quality. Pure + allowlisted: only known scalar
 * identifiers are extracted, from any of the provider shapes:
 *  - custom bridge: `attribution: { fbp, fbc, ttclid, gclid, utm_source, … }`
 *  - WooCommerce:   `meta_data: [{ key: '_ecomate_fbp' | 'fbp', value }]`
 *  - Shopify:       `note_attributes: [{ name: 'fbp', value }]`
 * Keys are matched case-insensitively with `_ecomate_`/`ecomate_` prefixes
 * stripped. Values are trimmed + length-capped; empty = absent.
 */
export interface ExternalAttribution {
  fbp?: string;
  fbc?: string;
  fbclid?: string;
  ttclid?: string;
  gclid?: string;
  gbraid?: string;
  wbraid?: string;
  msclkid?: string;
  utmSource?: string;
  utmMedium?: string;
  utmCampaign?: string;
  utmContent?: string;
  utmTerm?: string;
  sessionId?: string;
  referrer?: string;
  landingUrl?: string;
}

const KEY_MAP: Record<string, keyof ExternalAttribution> = {
  fbp: 'fbp', fbc: 'fbc', fbclid: 'fbclid', ttclid: 'ttclid',
  gclid: 'gclid', gbraid: 'gbraid', wbraid: 'wbraid', msclkid: 'msclkid',
  utm_source: 'utmSource', utmsource: 'utmSource',
  utm_medium: 'utmMedium', utmmedium: 'utmMedium',
  utm_campaign: 'utmCampaign', utmcampaign: 'utmCampaign',
  utm_content: 'utmContent', utmcontent: 'utmContent',
  utm_term: 'utmTerm', utmterm: 'utmTerm',
  session_id: 'sessionId', sessionid: 'sessionId',
  tracking_session_id: 'sessionId', ctx_id: 'sessionId', ctxid: 'sessionId',
  referrer: 'referrer', landing_url: 'landingUrl', landingurl: 'landingUrl',
};

function clean(v: unknown): string | undefined {
  if (typeof v !== 'string' && typeof v !== 'number') return undefined;
  const s = String(v).trim().slice(0, 512);
  return s || undefined;
}

function put(out: ExternalAttribution, rawKey: unknown, value: unknown): void {
  if (typeof rawKey !== 'string') return;
  const key = rawKey.trim().toLowerCase().replace(/^_?ecomate_/, '');
  const field = KEY_MAP[key];
  if (!field || out[field]) return; // first writer wins (explicit object first)
  const v = clean(value);
  if (v) out[field] = v;
}

export function extractExternalAttribution(
  raw: Record<string, unknown>,
): ExternalAttribution | null {
  const r = raw ?? {};
  const out: ExternalAttribution = {};
  const direct = r.attribution;
  if (direct && typeof direct === 'object' && !Array.isArray(direct)) {
    for (const [k, v] of Object.entries(direct as Record<string, unknown>)) {
      put(out, k, v);
    }
  }
  for (const listKey of ['meta_data', 'note_attributes'] as const) {
    const list = r[listKey];
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      if (!entry || typeof entry !== 'object') continue;
      const e = entry as Record<string, unknown>;
      put(out, e.key ?? e.name, e.value);
    }
  }
  return Object.keys(out).length ? out : null;
}

/** Identifier field names present (for the metering ledger — never values). */
export function attributionIdentifierKeys(
  a: ExternalAttribution | null | undefined,
): string[] {
  return a ? Object.keys(a).sort() : [];
}
