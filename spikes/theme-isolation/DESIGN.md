# Theme isolation spike — design

Status: **spike, not for merge** (Boss, 2026-12-30). Branch `spike/theme-isolation`,
no deploy. If the byte proof fails, no full theme work starts. Food work stays
in the old architecture until this spike is approved; nothing moves into
`themes/` yet.

Context: `~/workspace/template-architecture-audit-20261229/REPORT-BN.md`,
`REPLY-TO-CLAUDE-BN.md`, `website-isolation-color-root.md`.

## Question

Can EcoMate give every theme its own folder (page templates, sections, CSS,
manifest — WooCommerce/Shopify-style design freedom) while a tenant's page
bytes stay identical no matter how many themes exist (100 → 500 → 1000)?

## Structure under test

```
src/
  core/     headless core: catalog port, checkout state/validation/submit,
            settings isolation, cache identity, routing, schema derivation
  shared/   the only cross-theme primitives (Price, QtyStepper, RatingStars)
  themes/
    aurora/ manifest.json, pages/{Home,Product,Checkout}, sections/, CSS, widgets.ts
    bazaar/ same shape, structurally different (rail+list+bottom dock,
            popup bottom-sheet checkout)
  app/      root layout (no theme CSS/JS), generated theme-internal/<theme>/ routes
  proxy.ts  host -> tenant+website+theme, public URL -> internal theme route
```

Rules enforced by construction + tests (`tests/core.test.mjs`, 11 tests):

- A theme imports from `core/` and `shared/` only — never another theme.
- Merchant edits are declarative JSON validated against the **active**
  theme's manifest; the editor palette is exactly the active theme's
  sections (Shopify model). Unknown/other-theme sections and code-bearing
  keys (`customJs`/`customCss`/`customHtml`) are rejected by name — no
  silent drop, no silent Classic fallback.
- Checkout markup is the theme's; state, BD-phone validation (Bangla digits
  normalized), submit and the idempotency key are core's. Aurora proves a
  two-column page checkout, bazaar a popup bottom-sheet on the product page,
  both over the identical `useCheckout` core. Direct `/checkout` on a
  popup theme renders the same form as a page (deep link/refresh safe).
  Popup design notes: `<dialog>` + `showModal()` for focus trap/Escape,
  sheet on mobile, centred modal ≥768px (theme CSS decision), order-placed
  state replaces sheet content, closing mid-submit is blocked by core state
  (`submitting`), thank-you is a core route the theme skins (contract below).

## Three methods compared

### A. Per-theme generated route + proxy rewrite (spike primary)

Build-time generator scans `themes/*/manifest.json` and emits one static
route tree per theme (`app/theme-internal/<id>/…`), each importing exactly one theme.
Proxy resolves host → theme and rewrites clean public URLs (`/`,
`/products/<slug>`, `/checkout`) to the internal route. Internal `/theme-internal/*`
is 404 from outside. One build, one deployment, all themes.

### B. Theme-group separate build/deployment

Same code, `SPIKE_THEME_GROUP=a,b,c` limits generated routes to one group;
each group is its own build/image/deployment, proxy (or DNS/LB) routes a
tenant to the deployment serving its theme. Bounds build time/memory and
blast radius per deployment; costs N deployments, version skew between
groups, and tenant migration when a theme changes group.

### C. Runtime dynamic-import registry (control — current shape)

One route, `registry[themeId] = () => import(...)` over all themes. This is
the shape the audit proved leaks (Turbopack preloads sibling chunks).
Included so the comparison uses identical theme code, not a strawman.

Measured numbers: see evidence report
(`template-architecture-audit-20261229/evidence/spike-theme-isolation.md`).
Pass bar (Boss): after 100 dummy themes, theme A's shipped JS/CSS are
**byte-identical**; framework manifest growth reported as a number, not
hidden. Dummy themes are real-size (home/product/checkout, ~11KB CSS module,
client carousel) and reachable through runtime theme selection — folder-only
dummies would prove nothing.

## Public URL, client navigation, cache

- Public URL never contains the theme. Client `<Link>` hrefs are public
  paths; the RSC request for a client navigation hits the same proxy
  rewrite (verified by RSC-header request in the evidence report; a real
  browser click-through is still owed before any merge decision).
- Cache identity is `tenant|website|theme@version|docRevision`; a missing
  websiteId is a hard error, never a tenant-only shared entry (the audited
  color-mixing bug). Invalidation tags are scoped to one website; publish
  purges only that website's tag. CDN purge / multi-instance shared cache
  handler remains production work, not spike scope.
- Unknown host → 404. Registry down → last-known cache; cache miss → 503.
  Disabled/deleted domain never survives via cache (invalidation mandatory).

## Settings isolation (color bug)

Website-only keys (`brand_*`, `theme_document`, name/logo) exist only on the
website's own record: tenant/General-scope writes are rejected, there is no
inheritance and no fallback to another website, `isDefaultWebsite` comes
from the record, and the config cache is keyed per website. Tests prove:
second site color change leaves the main site unchanged in both cache-warm
orders, and the reverse. (The production fix itself is the separate
isolation PR; this spike locks the design + test shape.)

## Performance target

Outcome, not a byte superstition (Boss, 2026-12-30): mid-range Android + 4G,
LCP ≤ 2.5s, INP ≤ 200ms, CLS ≤ 0.1, and **page bytes do not grow as themes
are added**. 170KB first-load JS is one means, not the goal. Levers in this
design: per-theme route chunks (zero sibling bytes), server components by
default, client code only in interactive islands (qty, carousel, checkout),
theme CSS as its own module, shared/ kept tiny because it ships to everyone,
editor code never in the storefront bundle. Real-device LCP/INP/CLS is not
measured in this spike — staging measurement is a separate lane; the spike
proves the byte-invariance precondition.

## Mobile outcome: publish in 10 minutes from a phone

Design commitment (Boss, 2026-12-30): a new merchant on a phone can pick a
theme, set logo, color, images and text, hide/reorder sections, and publish
within 10 minutes; complex layout stays desktop. How the architecture makes
that possible:

- Theme choice is one tap in the gallery; applying a theme seeds a complete
  declarative document (demo content ghosted in preview only), so the site
  looks finished before any edit — the merchant replaces, never builds.
- Every editable thing is a schema-derived field (A1 below): the mobile
  editor renders the same field definitions as desktop, one field per
  screen, Bangla labels, big touch targets (≥48px), no free-form canvas
  required. Section hide/reorder is a list with move buttons, not drag.
- Image fields use the media picker with server-side optimize (WebP/AVIF,
  sized variants) — merchant never resizes by hand.
- Autosave draft + one Publish button; preview is the real storefront in an
  iframe at phone width, click-to-edit jumps to that section's fields.
- Because documents are declarative JSON, mobile edits cannot break layout
  or speed — the 10-minute path and the performance guarantee are the same
  mechanism.

## A1 schema single-source (design; spike implements the derivation slice)

One definition per section/block type is the only source of truth:

```
schema/sections/<type>.ts   (field kinds, Bangla labels, limits, defaults)
        │  codegen (CI drift gate: generated files must match)
        ├── admin editor fields (mobile + desktop)
        ├── storefront runtime validator + TS types
        ├── Rust validator (generated match arms / JSON Schema embedded)
        └── JSON Schema (document validation, import/export, migration)
```

Rules: adding a field = one edit + regenerate; hand-editing a generated
mirror fails CI. Schema versions are explicit (`schema: 2`) with a written
migration function per bump — old documents migrate, never silently fall
back. Variant/section retirement uses aliases for one major version, then a
named error in admin. The spike's `core/schema.ts` proves editor fields +
JSON Schema derive from one definition; Rust codegen is full-theme work.

## Contracts required before full theme work starts

Spike proves home/product/checkout only. No full theme starts until each of
these has a written contract (owner: core vs theme, data shape, cache,
empty/error states) and a test:

| Surface | Contract must fix |
|---|---|
| Cart (page + drawer) | Core cart state/actions; theme markup; drawer vs page is theme choice; price/discount/delivery figures always core-computed; empty state; quantity limits from stock |
| Thank-you | Core order summary data; theme skin; refresh/back safe; tracking events fire once (core) |
| Order tracking | Core lookup (phone+order id, Bangla digits); theme skin; not-found state leaks nothing |
| Account | Core auth/session (Better Auth); theme skins login/orders/addresses; no theme-owned auth |
| Search | Core query/results contract; theme results layout; empty state; Bangla query handling |
| 404 / static pages | Theme 404 + CMS page template; unknown product/category is a themed 404, never a crash or Classic leak |
| Merchant settings | Per-theme settings stored per website+theme; switching themes preserves each theme's settings; returning restores them |
| Theme update | Manifest version + document migration; published sites never break on theme update; preview-then-publish for major versions |
| Tracking | Pixel/CAPI/GA4/Clarity from core only, delayed, deduped event_id; themes cannot inject scripts |
| Header/footer/nav | Theme-owned anatomy fed by core menu/logo config; absent config = hidden, never placeholder |

## What this spike does not prove

Real-device LCP/INP/CLS, staging Network bytes, browser click-through
navigation, multi-instance cache sync, CDN purge, Rust-side validation,
editor UI, and 1000-theme behaviour beyond projection from 100/500 builds.
Each is named in the evidence report as unverified.
