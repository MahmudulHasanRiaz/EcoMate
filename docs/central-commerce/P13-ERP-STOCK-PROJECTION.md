# P13 — ERP Stock Projection (central commerce)

**Status:** LIVE in code. This document is the written record of the rules
implemented in `apps/backend/src/stores/sync/stock-status-sync.service.ts`,
`apps/backend/src/stores/providers/provider.contract.ts`
(`StockStatusFidelity`), and the WooCommerce / Shopify / custom-bridge
providers. It was written 2026-12-01 (Builder 1C, D14) because the code
cited this path and the file did not exist — the rules below are taken
from those implementations, not invented here.

**Staging proof:** the projection is implemented and covered by
`stock-status-sync.spec.ts`; proof against real Woo + Shopify stores is
tracked under D14 and stays open until it is run and signed off by Boss.

## Principle

> "ERP calculates the truth; every integrated store only receives a
> controlled stock projection."

EcoMate's ERP is the only source of truth for stock (Boss decisions
2026-11-23/24, restated 2026-12-01). Stock flows EcoMate → store only;
a store is never read from for stock decisions. P13 is operator-directed
and SUPERSEDES plan BR-06 (status-only) and BR-08 (Shopify zero-write).

## Threshold

**Default 5 units** (`STOCK_THRESHOLD_DEFAULT = 5`).

Precedence: per-store override (`Store.settings.stockLowThreshold`) →
product `lowStockQty` → default 5.

## Projection by provider fidelity

### `faithful` — WooCommerce, quantity-enabled Custom bridge

| ERP qty | What is written to the store |
|---|---|
| `> threshold` | `manage_stock: false` + `stock_status` only — **no quantity ever**. (WooCommerce re-derives the status from quantity 0 while a product manages stock, so the status write must disarm management to stick. The remote tracks nothing countable, so oversell is impossible.) |
| `1–threshold` | `manage_stock: true` + the ACTUAL quantity, in real time. |
| `0` | OUT_OF_STOCK — forced push + read-back verify. |

Same projection for variations (per-variation read/push where the
provider supports it; otherwise `VARIANT_STOCK_UNSUPPORTED`, skipped).

### `quantized-capped` — Shopify

| ERP qty | What is written to the store |
|---|---|
| `> threshold` | Capped quantity (= threshold, default 5) via InventoryLevel (tracked, deny policy). |
| `1–threshold` | Actual quantity, in real time. |
| `0` | Quantity 0 (selling stops) — forced push + read-back verify. |

### `unsupported` — zero writes, ever

No writes of any kind (BR-08 remainder). Per-change evaluations exit
monitor-only and the daily audit runs read-only, raising
`STOCK_DRIFT_MONITOR_ONLY` when EcoMate and the remote disagree.
Zero-write now applies ONLY to this fidelity.

## When a change pushes (BR-07 banding)

- `qty = 0` → forced push + read-back verify on every assigned store.
- `0 < qty < threshold` → immediate push per change.
- `qty >= threshold` → NO per-change push; the daily audit owns it
  (including the capped band) — **except an availability flip**: when the
  remote reads OUT_OF_STOCK and the desired state is IN_STOCK, the
  restock is pushed back IN even above threshold. The threshold gates
  quantity-only updates, not availability flips (stock-refill fix,
  2026-11-26).
- An explicit manual stock sync ("Sync stock only") bypasses the
  STALE_EVENT guard: an operator's explicit request re-evaluates live
  state and is never a stale event.

## Read-back verification

Every push is verified by reading the remote state back
(`STOCK_VERIFY`: 3 reads, 2 s apart — remotes may serve the pre-write
value for seconds after a push, so a lagging read-back never files a
false failure). A mismatch after the repair push is a classified
`STOCK_VERIFY_FAILED` failure (retry ladder, `StoreSyncIssue`).

## Change notification + race safety

- Every writer calls `notifyStockChanged()` AFTER commit, inside a
  non-propagating guard. No provider call ever happens inside a mutation.
  Notification only enqueues (debounced 1500 ms, coalesced by job id
  `stock:{storeId}:{productId}:{variantId}`); fan-out is per assigned
  store, so a product on MULTIPLE stores projects to ALL of them.
- The job never trusts its payload: it re-reads live state and computes a
  monotonic version (max stock-row `updatedAt` + ledger / physical
  timestamp). `version <= lastEvaluatedVersion` exits without pushing, so
  a stale event can never resurrect IN_STOCK over a newer OUT_OF_STOCK.
  The same-state cooldown (60 s) is keyed on (state + wire qty), so a
  4 → 3 unit step is never suppressed as "same state". Product-level
  versions live on `StoreProductMapping.lastEvaluatedVersion`;
  variant-level versions on `StoreVariantMapping.lastEvaluatedVersion`.

## Combos and the native store

- Combos are never pushed as products (BR-22); combo availability is
  `min(child availability)` for the audit trail.
- The own ERP website (NATIVE) is never a sync target (BR-20).

## Deviation note — zero-stock reject at ingest

Zero-stock orders are rejected at ingest. This is a narrow,
operator-directed deviation from BR-13/BR-16, recorded in
`store-order-ingest.service.ts` (header, "Deviation note"). It is the
only P13 deviation: everything else in this document follows the
projection exactly as implemented.
