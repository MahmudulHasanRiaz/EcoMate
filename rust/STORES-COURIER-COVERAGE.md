# Stores + Courier-Manager Coverage (Batch 6 lane C)

Node evidence: main `69d487c` — stores/{store-flags,store-identity,
store-sync-scope}.ts, dto/stores.dto.ts, stores.controller/service;
courier-manager/{courier-status-mapper,courier-settle-guard,
address-format}.ts, courier-manager.controller/service
(getCollectableAmount). Inventory: stores 77, courier-manager 56.

## Implemented (pure domain, golden-tested)
- Stores: STORE_KINDS, connection status + transitions
  (PENDING/CONNECTED/DISCONNECTED, disconnect retains binding),
  runtime kill-switch flags (only explicit 'false' disables;
  product-import + external tracking fail-closed), webhook body
  cap, domain normalisation + identity fingerprint sha256,
  syncScope/syncDirection parsing, order/product/import skip
  reasons (fail-open on missing store).
- Courier: SUPPORTED_COURIERS, DispatchStatus, exact status map
  (111 entries generated from Node table; explicit null =
  record-only vs miss), keyword fallback + guards (fail/error
  skip, approval_pending never settles, pickup+hold record-only,
  Rule 25 returned caps at RETURN_PENDING), Steadfast return map,
  return auto-create signals (Rule 27), settle guard, field/
  address limits, sanitize/normalize keys, address formatter,
  COD collectable poisha exact (PAID/full=0, paid-sum, partial,
  clamp; Node float taka, exact wins).
- API validation only: POST /api/stores kind, PATCH store
  initialSyncPolicy, dispatch/enabled courier name.

## Routes: 133 registered, 0 parity-ticked
- Stores 77 registered; 2 validate-then-501, 75 honest 501.
- Courier 56 registered; 2 validate-then-501, 54 honest 501.
- No SQL/provider legs yet; no live-DB proof.

## Remaining / unknowns
- Stores: CRUD + credential encryption/rotation, OAuth
  (Shopify/Woo), import/sync engines + queues, distribution
  availability, bridge config/contact/restriction/tracking,
  webhook intake/health/failures/replay, sync ops
  (attempts/issues/overrides/runs/retention), overrides,
  reconcile-orders, SKU mapping, internal release-identity.
- Courier: accounts/credential-sets/channel assignments CRUD +
  reveal (secret handling), dispatch booking per provider
  (Steadfast/Pathao/RedX/Carrybee payloads, name Mx. rule,
  bulk), tracking sync, customer history, default note,
  webhook intake/attempts/status, returns.
- sanitize truncates by char, Node by grapheme cluster — may
  split combining/ZWJ sequences; needs grapheme crate decision.
- Store status/healthState full vocabulary + health stale-sync
  rules not extracted; CreateStore name message approximated from
  class-validator defaults.
- Carrybee collectable cap + rounding (Math.round taka) pinned
  as constant/error only; booking leg must apply.
- Guard metadata (Roles/RequiresFeature admin_stores/import
  permission) is guard-lane seam, not enforced here.
