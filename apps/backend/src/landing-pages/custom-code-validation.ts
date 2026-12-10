import { BadRequestException } from '@nestjs/common';

/**
 * Save-time validation for landing-page custom code.
 *
 * Policy (landing builder, 2026-12-10): custom code is the tenant's own
 * code for the tenant's own storefront — the same trust model as Shopify
 * custom Liquid / WordPress custom HTML. There are NO construct bans:
 * <script>, <iframe>, <form>, event handlers, javascript: URLs,
 * @import, @font-face, etc. are all allowed. JavaScript has its own
 * `customJs` field (builder JS tab) and may also live in <script>
 * tags inside `customHtml`; CSS likewise in `customCss` / <style>.
 *
 * The server stays safe by construction, not by content filtering:
 *  - custom code is stored as inert text and served back as JSON; it is
 *    never executed, evaluated, rendered, or templated server-side;
 *  - writes require the edit/create landing-pages permission + the
 *    admin_landing_pages feature (controller), and every row is
 *    tenant-scoped by forced RLS (tenant_id policy + guard trigger);
 *  - the only save-time checks left are SIZE caps, so a page cannot be
 *    used to bloat storage / responses. Caps sum to under Fastify's
 *    default 1 MiB JSON body limit, so an over-cap payload gets this
 *    validator's named 400 instead of an opaque 413.
 *
 * Render-side contract (implemented storefront/admin, NOT enforced
 * here): tenant JS runs only in an opaque-origin sandboxed iframe
 * (sandbox="allow-scripts", no allow-same-origin) with a document CSP
 * blocking network egress — in the admin preview and on the public
 * landing route alike. Backend content filtering cannot substitute
 * for that boundary.
 */

// Budget: 384 + 128 + 128 + 256 + 16 = 912 KB, under Fastify's 1 MiB
// body limit with headroom for JSON escaping / the other fields.
// (customHtml was 512 KB before customJs existed; the old save cap
// was 100 KB, so 384 KB breaks no previously-savable page.)
export const CUSTOM_HTML_MAX_BYTES = 384 * 1024;
export const CUSTOM_CSS_MAX_BYTES = 128 * 1024;
export const CUSTOM_JS_MAX_BYTES = 128 * 1024;
export const SECTIONS_MAX_BYTES = 256 * 1024;
export const TRACKING_JSON_MAX_BYTES = 16 * 1024;
export const PRODUCT_IDS_MAX = 200;
export const COMBO_IDS_MAX = 200;

export interface CustomCodeInput {
  customHtml?: string | null;
  customCss?: string | null;
  customJs?: string | null;
  sections?: unknown;
  trackingJson?: unknown;
  productIds?: unknown;
  comboIds?: unknown;
}

function byteLength(value: string): number {
  return Buffer.byteLength(value, 'utf8');
}

/** Serialized size of a JSON payload; undefined when not serializable. */
function jsonByteLength(value: unknown): number | undefined {
  try {
    const json = JSON.stringify(value);
    return json === undefined ? undefined : byteLength(json);
  } catch {
    return undefined;
  }
}

function checkStringField(
  violations: string[],
  field: string,
  value: unknown,
  maxBytes: number,
  maxLabel: string,
): void {
  if (value === undefined || value === null) return;
  if (typeof value !== 'string') {
    violations.push(`${field} must be a string`);
    return;
  }
  const bytes = byteLength(value);
  if (bytes > maxBytes) {
    violations.push(
      `${field} exceeds the ${maxLabel} size limit (${bytes} bytes)`,
    );
  }
}

function checkJsonField(
  violations: string[],
  field: string,
  value: unknown,
  maxBytes: number,
  maxLabel: string,
): void {
  if (value === undefined || value === null) return;
  const bytes = jsonByteLength(value);
  if (bytes === undefined) {
    violations.push(`${field} must be JSON-serializable`);
    return;
  }
  if (bytes > maxBytes) {
    violations.push(
      `${field} exceeds the ${maxLabel} size limit (${bytes} bytes)`,
    );
  }
}

function checkIdList(
  violations: string[],
  field: string,
  value: unknown,
  max: number,
): void {
  if (value === undefined || value === null) return;
  if (!Array.isArray(value)) {
    violations.push(`${field} must be an array`);
    return;
  }
  if (value.length > max) {
    violations.push(
      `${field} exceeds the ${max} item limit (${value.length} items)`,
    );
  }
  if (value.some((v) => typeof v !== 'string' || v.length > 64)) {
    violations.push(
      `${field} must contain only id strings of at most 64 characters`,
    );
  }
}

/**
 * Validate a landing-page save payload. Returns one message per
 * violation found (empty array = valid). Never throws — use
 * {@link assertValidCustomCode} for the fail-fast behaviour the
 * service needs. Content constructs are never violations; only
 * type/shape and size are.
 */
export function validateCustomCode(input: CustomCodeInput): string[] {
  const violations: string[] = [];
  if (!input) return violations;

  checkStringField(
    violations,
    'customHtml',
    input.customHtml,
    CUSTOM_HTML_MAX_BYTES,
    '384 KB',
  );
  checkStringField(
    violations,
    'customCss',
    input.customCss,
    CUSTOM_CSS_MAX_BYTES,
    '128 KB',
  );
  checkStringField(
    violations,
    'customJs',
    input.customJs,
    CUSTOM_JS_MAX_BYTES,
    '128 KB',
  );
  checkJsonField(
    violations,
    'sections',
    input.sections,
    SECTIONS_MAX_BYTES,
    '256 KB',
  );
  checkJsonField(
    violations,
    'trackingJson',
    input.trackingJson,
    TRACKING_JSON_MAX_BYTES,
    '16 KB',
  );
  checkIdList(violations, 'productIds', input.productIds, PRODUCT_IDS_MAX);
  checkIdList(violations, 'comboIds', input.comboIds, COMBO_IDS_MAX);

  return violations;
}

/** Fail fast: throw a single 400 listing every violation found. */
export function assertValidCustomCode(input: CustomCodeInput): void {
  const violations = validateCustomCode(input);
  if (violations.length === 0) return;
  throw new BadRequestException(
    `Invalid landing page payload:\n${violations.map((v) => `- ${v}`).join('\n')}`,
  );
}
