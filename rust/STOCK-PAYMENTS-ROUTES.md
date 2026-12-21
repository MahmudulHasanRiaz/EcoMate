# Batch 2 lane C route coverage (stock/inventory + payments/gateways)

Source: inventory/routes.csv (main 69d487c). Skeleton = route registered
in crates/ecomate-api/src/{stock,payments,warehouses}/mod.rs returning 501; pure logic in
ecomate-domain {stock,payments}/{model,rules,errors,tests}.rs. NO route is parity-ticked yet.

| Module | Routes | Skeleton | Pure logic | Remaining |
|---|---|---|---|---|
| inventory (+physical) | 27 | 27 | reserve/release/deduct/ledger/adjust guards | SQL legs, costing lots, reconcile, valuation, reports |
| payments | 4 | 4 | create status, verify machine, order status, overpay, dedupe | SQL tx, journal/bridge/COD hooks, settings |
| gateways (bkash/piprapay incl.) | 27 | 27 | visibility surfaces | credential encryption, PGW create/callback, webhook verify |
| warehouses | 23 | 23 | — | CRUD + bin/zone/rack/shelf SQL, limit guard |
| suppliers | 8 | 8 | — | CRUD + supplier payments |
| purchases | 10 | 10 | — | PO/GRN/short-close/cancel + stock-in legs |
| customer-credit | 2 | 2 | overpay grant calc | grant/spend ledger SQL |

Total lane scope: 101 routes skeleton-registered, 0 parity-ticked.

## Risks / unknowns
- Duplicate Node `GET /api/gateways/:code` (3 handlers) — winner
  unverified; skeleton registers once.
- Costing lots (FIFO) deduction in stock.service deductCostingLots —
  money-adjacent, Batch 4 parity; do not approximate.
- Gateway credentials encrypted at rest (encryptGatewayCredentials);
  format must be pinned before gateway write legs.
- bKash PGW callback + PipraPay webhook: signature/idempotency rules
  not yet extracted; public + checkout rate-limit.
- Reservation expiry/TTL and transfer-request state machine not yet
  extracted from stock.service (2283 lines).
- Money: Node amount via Number() check then exact money(String) —
  float-edge inputs (e.g. 0.1+0.2) need golden cases; Rust poisha exact.
