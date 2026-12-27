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
    title: 'Checkout — platform mount point',
    content:
      'To sell the assigned products with the platform checkout (name, phone, address, ' +
      'delivery zone, Cash on Delivery), include this element ONCE where the order form ' +
      'should appear:\n\n<div id="ecomate-checkout-mount"></div>\n\n' +
      'The platform renders the real checkout there and submits orders itself. In the ' +
      'admin preview it shows as a dashed placeholder. Form submission itself is blocked ' +
      'in the sandbox, so handle any other form (lead capture, newsletter) with JavaScript ' +
      'and preventDefault — it cannot POST anywhere (no network egress); orders for ' +
      'assigned products go through the mount point or EcoMate.checkout.submit, not a ' +
      'home-made order form.',
  },
  {
    title: 'Products & the EcoMate bridge — assigned in the Products tab',
    content:
      'Products are assigned in the admin Products tab. Inside the page, window.EcoMate ' +
      'exposes them: EcoMate.products is an array of {id, name, slug, price, salePrice, ' +
      'basePrice, stock, images, variants:[{id, label, price, stock, isActive}]} with real ' +
      'prices/stock — render from it instead of hardcoding prices, which go stale. ' +
      'EcoMate.loadProducts() returns a Promise of the same refreshed list. ' +
      'EcoMate.checkout.submit({name, phone, address, deliveryZone: "inside_dhaka" | ' +
      '"outside_dhaka", items:[{productId, variantId, quantity}]}) places a Cash on Delivery ' +
      'order for assigned products only (prices/shipping are computed by the platform; ' +
      'online payment needs the platform checkout form). EcoMate.track(event, data) fires ' +
      'ViewContent/AddToCart/Lead/InitiateCheckout. EcoMate.scrollToCheckout() scrolls to ' +
      'the checkout mount. In the admin preview EcoMate exists as an inert stub ' +
      '(products: [], checkout disabled), so guard for empty products.',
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
      'Platform tracking (PageView, ViewContent) fires automatically for the page. Do not ' +
      'add your own copy of the platform pixels. If you add extra analytics of your own, ' +
      'keep it inside your code and be aware it runs in the sandboxed iframe.',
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
