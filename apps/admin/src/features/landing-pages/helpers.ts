import { getStorefrontUrl } from '@/lib/utils'
import type { LandingPage } from './api'

export type LandingPageStatus = 'Published' | 'Draft' | 'Unpublished'

/**
 * Derive the list status from the row. The backend `unpublish` sets only
 * `isActive: false` and leaves `isDraft: false`, so `isDraft` alone lies:
 * a page that was published once and then unpublished is NOT a draft.
 * Draft = never published; Unpublished = published once, now inactive.
 */
export function getLandingPageStatus(
  p: Pick<LandingPage, 'isActive' | 'isDraft' | 'publishedAt'>,
): LandingPageStatus {
  if (p.isActive && !p.isDraft) return 'Published'
  if (p.publishedAt) return 'Unpublished'
  return 'Draft'
}

/** Merge the new primary colour into the stored trackingJson, preserving
 *  every other key (ogImage, …) instead of overwriting the whole object. */
export type CheckoutFieldMode = 'inherit' | 'off' | 'optional' | 'required'
export type CheckoutExpandMode = 'inherit' | 'expanded' | 'collapsed'
export interface LandingCheckoutFields {
  district: CheckoutFieldMode; thana: CheckoutFieldMode
  coupon: CheckoutExpandMode; notes: CheckoutExpandMode
}
const CHECKOUT_FIELD_MODES = new Set(['inherit', 'off', 'optional', 'required'])
/** Per-landing district/thana mode; absent/junk = inherit the
 *  website override / General checkout default. */
export function landingCheckoutFields(
  trackingJson: Record<string, any> | null | undefined,
): LandingCheckoutFields {
  const cf = trackingJson?.checkoutFields || {}
  const mode = (v: any): CheckoutFieldMode => CHECKOUT_FIELD_MODES.has(v) ? v : 'inherit'
  const expand = (v: any): CheckoutExpandMode =>
    v === 'expanded' || v === 'collapsed' ? v : 'inherit'
  return { district: mode(cf.district), thana: mode(cf.thana),
    coupon: expand(cf.coupon), notes: expand(cf.notes) }
}

export function mergeTrackingJson(
  existing: Record<string, any> | null | undefined,
  primaryColor: string,
  contactWidgetEnabled = true,
  checkoutFields?: LandingCheckoutFields,
): Record<string, any> {
  return { ...(existing || {}), primaryColor, contactWidgetEnabled,
    ...(checkoutFields ? { checkoutFields } : {}) }
}

/** Per-landing contact-widget toggle: absent = ON (pages created
 *  before this setting keep showing the storefront's default
 *  contact widget); only an explicit false turns it off. */
export function isContactWidgetEnabled(
  trackingJson: Record<string, any> | null | undefined,
): boolean {
  return trackingJson?.contactWidgetEnabled !== false
}

export interface SavePayloadInput {
  title: string
  slug: string
  pageType: string
  templateId: string
  sections: any[]
  customHtml: string
  customCss: string
  customJs: string
  productIds: string[]
  primaryColor: string
  contactWidgetEnabled?: boolean
  checkoutFields?: LandingCheckoutFields
  existingTrackingJson?: Record<string, any> | null
  /** Phase 7: undefined = omit (single-website tenant). */
  websiteId?: string | null
}

/**
 * The exact payload handleSave sends. BOTH modes' content is sent
 * as-is for BOTH page types — all three custom-code fields, sections
 * and templateId: switching Template <-> Custom Code and saving must
 * never silently wipe the work in the other mode (sections: null
 * would null the stored template layout); pageType alone decides
 * what the storefront renders. comboIds are never sent: combos are
 * assigned but rendered nowhere, and existing rows keep their stored
 * value untouched server-side.
 */
export function buildSavePayload(input: SavePayloadInput): Record<string, any> {
  return {
    title: input.title,
    slug: input.slug,
    pageType: input.pageType,
    templateId: input.templateId,
    sections: input.sections,
    customHtml: input.customHtml,
    customCss: input.customCss,
    customJs: input.customJs,
    productIds: input.productIds,
    trackingJson: mergeTrackingJson(input.existingTrackingJson, input.primaryColor, input.contactWidgetEnabled ?? true, input.checkoutFields),
    ...(input.websiteId !== undefined ? { websiteId: input.websiteId } : {}),
  }
}

/**
 * Duplicate payload. Copies the full custom code (HTML + CSS + JS) and
 * trackingJson (brand colour / ogImage) — the old inline clone dropped
 * both the JS (it did not exist) and trackingJson, so a duplicated page
 * silently lost its brand colour. comboIds intentionally NOT cloned:
 * combos render nowhere; the copy starts without them.
 */
export function buildClonePayload(row: LandingPage, now = Date.now()): Record<string, any> {
  return {
    // Backend caps title at 200 chars — a max-length original must
    // still duplicate instead of 400ing on the 'Copy of ' prefix.
    title: `Copy of ${row.title}`.slice(0, 200),
    slug: `${row.slug}-copy-${now}`.slice(0, 60),
    pageType: row.pageType,
    templateId: row.templateId,
    sections: row.sections,
    customHtml: row.customHtml,
    customCss: row.customCss,
    customJs: row.customJs,
    productIds: Array.isArray(row.productIds) ? row.productIds : [],
    trackingJson: row.trackingJson ?? {},
    ...(row.websiteId !== undefined ? { websiteId: row.websiteId } : {}),
  }
}

/** A custom page needs at least one non-empty code field — HTML-only,
 *  CSS-only and JS-only pages are all legitimate with full code freedom. */
export function isCustomCodeEmpty(html: string, css: string, js: string): boolean {
  return !html.trim() && !css.trim() && !js.trim()
}

/**
 * Human message from an API error. Nest validation errors carry
 * `message` as an ARRAY of strings — rendering that raw in a toast
 * showed a comma-joined blob; join with newlines instead.
 */
export function extractApiErrorMessage(error: any, fallback = 'Error'): string {
  const message = error?.response?.data?.message ?? error?.message
  if (Array.isArray(message)) return message.filter(Boolean).join('\n') || fallback
  if (typeof message === 'string' && message.trim()) return message
  return fallback
}

/**
 * Sandbox tokens for the in-editor custom-code preview iframe.
 * `allow-scripts` ONLY — deliberately NO `allow-same-origin`: together
 * they would let the previewed code reach the admin origin (cookies,
 * storage, parent DOM) and defeat the sandbox entirely. Without it the
 * srcDoc document gets an opaque origin, so arbitrary HTML/CSS/JS runs
 * with zero access to the admin session. No allow-top-navigation /
 * allow-popups / allow-forms / allow-modals either: preview code cannot
 * navigate the admin tab, open tabs, submit forms or pop dialogs.
 */
export const CUSTOM_PREVIEW_SANDBOX = 'allow-scripts'

/**
 * True CSS-pixel viewports for the builder preview. Desktop renders at
 * a real 1280px layout width (media queries, grid columns and hero
 * proportions behave exactly as on a desktop screen) and is then
 * scaled down to fit the small builder section; mobile renders at
 * 390px. Scaling is visual only — the iframe's layout viewport stays
 * at these sizes.
 */
export const CUSTOM_PREVIEW_VIEWPORTS = {
  desktop: { width: 1280, height: 800 },
  mobile: { width: 390, height: 844 },
} as const

export type CustomPreviewDevice = keyof typeof CUSTOM_PREVIEW_VIEWPORTS

/** Fit `device`'s viewport into `containerWidth`, never upscale. */
export function computeCustomPreviewScale(containerWidth: number, device: CustomPreviewDevice): number {
  if (!containerWidth || containerWidth <= 0) return 1
  return Math.min(1, containerWidth / CUSTOM_PREVIEW_VIEWPORTS[device].width)
}

export interface CustomCodeFields {
  customHtml: string
  customCss: string
  customJs: string
  title?: string
}

/**
 * Same document CSP the storefront sandbox applies live
 * (apps/storefront/lib/landing-sandbox.ts LANDING_SANDBOX_CSP) — the
 * preview must fail exactly where the published page fails (no
 * fetch/XHR egress, no external scripts, YouTube-only frames), never
 * silently work in preview and break live. Keep the two in sync.
 */
export const CUSTOM_PREVIEW_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; " +
  "style-src 'unsafe-inline' https://fonts.googleapis.com https://fonts.cdnfonts.com; " +
  "img-src https: data: blob:; media-src https: data: blob:; " +
  "font-src https://fonts.gstatic.com https://fonts.cdnfonts.com data:; " +
  "connect-src 'none'; frame-src https://www.youtube.com https://www.youtube-nocookie.com; " +
  "form-action 'none'; base-uri 'none'; object-src 'none'"

/** Preview stand-in for the live EcoMate bridge (products/checkout/
 *  track) so code written against it previews without throwing;
 *  checkout is inert here — the real form is platform-rendered live. */
const ECOMATE_PREVIEW_STUB =
  '<script>window.EcoMate={version:"preview",config:{currency:"BDT"},products:[],' +
  'loadProducts:function(){return Promise.resolve([])},' +
  'checkout:{submit:function(){return Promise.reject(new Error("Checkout is disabled in preview"))},captureLead:function(){return Promise.resolve({accepted:false})},setItems:function(){return Promise.resolve({accepted:true})},validateCoupon:function(){return Promise.resolve({valid:false,message:"Preview"})},config:function(){return Promise.resolve({currency:"BDT",checkout:{},shippingOptions:[]})}},' +
  'track:function(){},scrollToCheckout:function(){}};</script>'

const escapeHtmlText = (v: string) =>
  v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

/** Neutralise a closing tag inside injected CSS/JS so a literal
 *  "</style>" / "</script>" in a string cannot break out of its element
 *  in the preview document (the code itself is unchanged when parsed). */
const escapeClosingTag = (code: string, tag: string) =>
  code.replace(new RegExp(`</(${tag})`, 'gi'), '<\\/$1')

/** Preview-only placeholder so the platform checkout mount is visible
 *  while designing (the real form is rendered by the platform live). */
const CHECKOUT_MOUNT_PREVIEW_CSS =
  '#ecomate-checkout-mount:empty{border:2px dashed #94a3b8;border-radius:4px;padding:32px 16px;text-align:center;color:#64748b;font:14px system-ui,sans-serif}' +
  '#ecomate-checkout-mount:empty::after{content:"Checkout form (rendered by the platform)"}'

/**
 * Build the srcDoc document for the sandboxed preview.
 *
 * Full freedom, both shapes:
 * - Full document in the HTML field (<!DOCTYPE html> / <html>…): used
 *   as-is; the CSS field is injected before </head> (or prepended) and
 *   the JS field before </body> (or appended).
 * - Fragment: wrapped in a minimal document (charset + viewport + the
 *   page title). No wrapper element and no CSS scoping — `body { … }`
 *   and any selector work exactly as written.
 */
export function buildCustomPreviewDocument({ customHtml, customCss, customJs, title }: CustomCodeFields): string {
  const styleTag = customCss.trim()
    ? `<style>${escapeClosingTag(customCss, 'style')}</style>`
    : ''
  const scriptTag = customJs.trim()
    ? `<script>${escapeClosingTag(customJs, 'script')}</script>`
    : ''
  const mountCss = `<style>${CHECKOUT_MOUNT_PREVIEW_CSS}</style>`

  const cspTag = `<meta http-equiv="Content-Security-Policy" content="${CUSTOM_PREVIEW_CSP}" />`

  if (/<!doctype\s+html|<html[\s>]/i.test(customHtml)) {
    let doc = customHtml
    // CSP + bridge stub at the START of head (CSP must precede tenant
    // code to govern it, as live); CSS field + mount placeholder at
    // the END of head so operator styles win over their own head CSS
    // exactly as the live injection order does.
    const headStart = `${cspTag}${ECOMATE_PREVIEW_STUB}`
    const headEnd = `${styleTag}${mountCss}`
    if (/<head[^>]*>/i.test(doc)) {
      doc = doc.replace(/<head[^>]*>/i, (m) => `${m}${headStart}`)
      doc = /<\/head\s*>/i.test(doc)
        ? doc.replace(/<\/head\s*>/i, `${headEnd}</head>`)
        : `${doc}${headEnd}`
    } else if (/<html[^>]*>/i.test(doc)) {
      doc = doc.replace(/<html[^>]*>/i, (m) => `${m}<head>${headStart}${headEnd}</head>`)
    } else {
      doc = doc.replace(/<!doctype\s+html[^>]*>/i, (m) => `${m}<head>${headStart}${headEnd}</head>`)
    }
    if (scriptTag) {
      doc = /<\/body\s*>/i.test(doc)
        ? doc.replace(/<\/body\s*>/i, `${scriptTag}</body>`)
        : `${doc}${scriptTag}`
    }
    return doc
  }

  return [
    '<!DOCTYPE html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8" />',
    '<meta name="viewport" content="width=device-width, initial-scale=1" />',
    cspTag,
    `<title>${escapeHtmlText(title || 'Landing page preview')}</title>`,
    ECOMATE_PREVIEW_STUB,
    styleTag,
    mountCss,
    '</head>',
    '<body>',
    customHtml,
    scriptTag,
    '</body>',
    '</html>',
  ].join('\n')
}

/** Absolute storefront preview URL. A relative /landing/… URL 404s on the
 *  admin host, so the origin must come from getStorefrontUrl(). */
/**
 * Open the preview tab synchronously (popup blockers) and return its
 * handle so the caller can navigate it after the save succeeds.
 * `window.open(url, '_blank', 'noopener')` returns null by spec, so
 * passing noopener here would strand a blank about:blank tab and the
 * later navigation would be popup-blocked (staging proof 2026-12-29).
 * Open without features, then sever opener before navigating.
 */
export function openPreviewWindow(
  open: (url: string, target: string) => { opener: unknown; location: { href: string }; close: () => void } | null =
    (url, target) => window.open(url, target),
): { opener: unknown; location: { href: string }; close: () => void } | null {
  const win = open('', '_blank')
  if (win) win.opener = null
  return win
}

export function buildPreviewUrl(slug: string, storefrontUrl?: string): string {
  return `${getStorefrontUrl(storefrontUrl)}/landing/${slug}?preview=true`
}

/** Absolute storefront URL for a published page (list "View" action). */
export function buildStorefrontPageUrl(slug: string, storefrontUrl?: string): string {
  return `${getStorefrontUrl(storefrontUrl)}/landing/${slug}`
}
