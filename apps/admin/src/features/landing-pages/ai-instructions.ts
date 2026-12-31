/**
 * Single shared source for the custom-code contract.
 *
 * The Prompt Reference modal, the "Copy AI instructions" action, and the
 * copy in the custom-code tab ALL read from this file — so the modal and
 * the copied text can never drift apart.
 *
 * Contract (full-freedom custom code): the operator gets three fields —
 * HTML, CSS and JavaScript — with NO tag/attribute/construct allowlist:
 * nothing is stripped or rewritten. The safety boundary is not a
 * sanitizer, it is the sandboxed iframe the page runs in (opaque
 * origin in the admin preview; the storefront renders custom pages
 * the same way, with the same document CSP) — custom code can never
 * reach the admin session, the storefront app, cookies or storage of
 * either origin. That sandbox has hard edges the copy below states
 * honestly (no network egress, no external scripts, YouTube-only
 * frames): promising fetch()/CDNs here would produce pages that work
 * in a plain browser and silently break live. Commerce goes through
 * the EcoMate bridge + checkout mount, never direct API calls.
 */

export const CHECKOUT_MOUNT_HTML = '<div id="ecomate-checkout-mount"></div>'

export interface AiInstructionSection {
  title: string
  content: string
}

/**
 * The sections shown in the Prompt Reference modal. The copied
 * instructions are built FROM these sections (see buildAiInstructions),
 * so modal and copy can never disagree.
 */
export const AI_INSTRUCTION_SECTIONS: AiInstructionSection[] = [
  {
    title: 'Three fields — HTML, CSS, JavaScript, full freedom',
    content:
      'Custom code has three fields: HTML, CSS and JavaScript. There is NO allowlist and ' +
      'nothing is stripped: any tags, attributes, inline <style>/<script>, event handlers ' +
      'and forms are all allowed. Put markup in the HTML field, styles in the CSS field and ' +
      'behaviour in the JavaScript field — or inline them in the HTML field if you prefer; ' +
      'both work. Size caps: HTML 384 KB, CSS 128 KB, JavaScript 128 KB.',
  },
  {
    title: 'HTML — fragment or full document',
    content:
      'The HTML field accepts either an HTML fragment (the content inside the page body) ' +
      'or a complete document (<!DOCTYPE html><html><head>…</head><body>…</body></html>). ' +
      'With a fragment, the platform adds the document shell (charset, viewport, title) ' +
      'around it. With a full document, your document is used as-is and the CSS/JS fields ' +
      'are injected into it (CSS into <head>, JS at the end of <body>).',
  },
  {
    title: 'CSS — plain CSS, unscoped',
    content:
      'Write plain CSS in the CSS field. It is NOT scoped or rewritten: any selector works, ' +
      'including body, :root, @media, @keyframes and CSS variables. @font-face with an https ' +
      'font file works, and Google Fonts / cdnfonts stylesheets load; other external ' +
      'stylesheets (@import to any other host) are blocked by the sandbox CSP. Tailwind ' +
      'utility classes only work if you paste the compiled CSS yourself — the Tailwind CDN ' +
      'script cannot load (external scripts are blocked, see JavaScript).',
  },
  {
    title: 'JavaScript — runs in a sandboxed iframe',
    content:
      'JavaScript in the JS field (and any inline <script>) runs as a classic script after ' +
      'the HTML, inside a sandboxed iframe with an opaque origin. That means: no access to ' +
      'the parent page, the admin panel, EcoMate Website cookies/storage, or window.parent — ' +
      'localStorage/sessionStorage and document.cookie are unavailable and may throw, so ' +
      'guard them. Network egress is blocked: fetch()/XHR/WebSocket to ANY origin ' +
      '(including public APIs and your own store API) will fail, and external ' +
      '<script src> libraries (jQuery, Tailwind CDN, sliders) cannot load — paste any ' +
      'library code inline into the JavaScript field instead. Everything self-contained ' +
      'works: DOM manipulation, countdowns, sliders, variant pickers. DOMContentLoaded ' +
      'is not needed; the script runs last.',
  },
  {
    title: 'Checkout — ONE engine everywhere (mount recommended)',
    content:
      'Every EcoMate surface runs the SAME checkout engine: website templates, landing ' +
      'templates and custom code. Never build a static/home-made order form that posts ' +
      'anywhere else. Recommended: include the platform mount ONCE where the order form ' +
      'should appear:\n\n<div id="ecomate-checkout-mount"></div>\n\n' +
      'The platform renders the full checkout there: name/phone/email/district/thana/' +
      'address/notes (per store config), coupon apply + auto-discounts, delivery options/' +
      'district charge/free-delivery, Cash on Delivery + full online + partial/advance ' +
      'payment with the shared payment popup, incomplete-lead capture and tracking. ' +
      'Sync your picker into it with EcoMate.checkout.setItems([{productId, variantId, ' +
      'quantity}]) whenever selection changes (required on multi-product pages). ' +
      'Do NOT also render your own order form beside the mount. In admin preview the ' +
      'mount is a dashed placeholder.',
  },
  {
    title: 'Products & the EcoMate bridge — assigned in the Products tab',
    content:
      'Products are assigned in the admin Products tab. window.EcoMate.products is an ' +
      'array of {id, name, slug, price, salePrice, basePrice, stock, images, ' +
      'variants:[{id, label, price, stock, isActive}]} — render from it, never hardcode ' +
      'prices. EcoMate.loadProducts() refreshes it. Full bridge: ' +
      'EcoMate.checkout.setItems(items) syncs the mount cart; ' +
      'EcoMate.checkout.config() returns {currency, checkout, shippingMode, ' +
      'shippingOptions, delivery, districtCharges} so your UI can show true charges ' +
      'and required fields; EcoMate.checkout.validateCoupon(code) validates a coupon ' +
      'before submit; EcoMate.checkout.captureLead({name, phone, email, address, ' +
      'district, thana, items}) captures an incomplete lead as the visitor types; ' +
      'EcoMate.checkout.submit({name, phone, email, address, district, thana, notes, ' +
      'deliveryZone, shippingOptionId, couponCode, paymentOptionType: ' +
      '"CASH_ON_DELIVERY" | "FULL_PAYMENT" | "PARTIAL_PAYMENT", gatewayCode, ' +
      'partialAmount, items:[{productId, variantId, quantity}]}) places the order ' +
      'through the same engine (assigned products only; prices, shipping, discounts ' +
      'and gateway entitlement are computed/verified by the platform; online/partial ' +
      'opens the shared payment popup in the parent page) and resolves ' +
      '{id, orderNumber, total}. EcoMate.track(event, data): ViewContent/AddToCart ' +
      'take {productId, variantId, quantity}; InitiateCheckout takes {items:[...]}; ' +
      'Lead takes {phone, name, email}. Values are re-derived by the platform — never ' +
      'send prices/values. EcoMate.scrollToCheckout() scrolls to the mount. In admin ' +
      'preview EcoMate is an inert stub (products: []), so guard for empty products.',
  },
  {
    title: 'Images, links & embeds',
    content:
      'Images and media: use https: URLs (upload to the Media Library and use the URL it ' +
      'gives you) and always set alt text; http: subresources are blocked. External links ' +
      '(https:, mailto:, tel:) open in a new tab. The only embeddable iframe is YouTube — ' +
      'maps and social widgets will not load; use a linked image instead. In the admin ' +
      'preview, navigation and form submission are blocked by the sandbox — that is ' +
      'preview-only; check links on the published page.',
  },
  {
    title: 'Tracking — automatic, do not duplicate',
    content:
      'Platform tracking (PageView, primary ViewContent, AddToCart, InitiateCheckout, ' +
      'Lead, Purchase — browser pixel + server mirror, per-website/per-landing groups) ' +
      'fires automatically through the checkout engine. Do not add your own pixels or ' +
      'analytics snippets: external scripts and network egress are blocked by the ' +
      'sandbox CSP, so they cannot work. Use EcoMate.track only for genuine extra ' +
      'ViewContent/AddToCart/Lead/InitiateCheckout moments.',
  },
]

/**
 * The full structured instruction block a user pastes into ANY AI together
 * with their requirements. Built from AI_INSTRUCTION_SECTIONS so the copied
 * text always matches the Prompt Reference modal.
 */
export function buildAiInstructions(requirements = ''): string {
  const req = requirements.trim()
  const sections = AI_INSTRUCTION_SECTIONS.map(
    (s) => `## ${s.title}\n${s.content}`,
  ).join('\n\n')
  return [
    'You are building a custom landing page for EcoMate (an e-commerce website in Bangladesh).',
    'You have full HTML, CSS and JavaScript freedom — follow the contract below for how the three fields and the platform pieces fit together.',
    '',
    '# Custom code contract',
    '',
    sections,
    '',
    '# Your requirements',
    req || '[Describe your page here: audience, sections, headline, offer, language (Bengali/English), colours, images.]',
    '',
    'Return THREE blocks: (1) the HTML, (2) the CSS for the CSS field, (3) the JavaScript for the JavaScript field. Nothing else.',
  ].join('\n')
}
