# Money/Stock Dual-Path Census (Packet 21-C, 2026-12-17)

Integrate as `MONEY-STOCK-CENSUS.md`. Design census only — no code change, no push.
Mirror: `~/workspace/ecomate-drizzle/apps/backend` (registry = 159 closures, matches
PACKET-20-REPORT head state; all flags OFF). Inputs read: PACKET-20-REPORT,
RECOUNT-PACKET18, CAUTIONS-TRACKER.

## Method / honest-count rules

Delegate sites = RECOUNT-PACKET18 regex
`\b(prisma|tx|client|db)\.<model>\.(find*|count|aggregate|groupBy|create*|update*|upsert|delete*)`
in production `src/<module>/**/*.ts`, excluding `*.spec.ts` and `*-drizzle*`
repository files. **Fallback-inclusive**: converted sites still contain their Prisma
leg, so totals do not drop as closures land. "Pinned/remaining" below is therefore
derived from each drizzle repository's documented EXCLUSIONS/PINNED header +
packet 18–20 safe-write scope, not from grep alone. Known noise (same as recount):
other receivers/dynamic delegates missed, loop sites count once, `$transaction`
count includes comment mentions.

## Totals

| Group | Sites | Reads | Writes | $transaction mentions | $queryRaw/$executeRaw | *Unsafe |
|---|---|---|---|---|---|---|
| Money (12 modules) | 754 | 531 | 223 | 52 | 15 | 11 |
| Stock (6 modules) | 463 | 311 | 152 | 25 | 6 | 7 |
| **Total** | **1,217** | **842** | **375** | **77** | **21** | **18** |

Safe non-money writes already dual-pathed inside these modules (packet 18–20:
warehouses CRUD, packing locks, dispatch resolveFlagged, courier mapping/exceptions,
orders notes/assign/trash/edit-lock, payroll reviewed, commissions rule-config,
returns status legs, refunds reject, reconciliation finish, purchases config/remove,
inventory reject-transfer) ≈ 70–80 write legs. **Pinned residue estimate:
~295–305 write sites + ~200–300 reads that live inside write closures
(pre-reads/guard reads that must move with their tx) ≈ 500–600 sites.**
The rest of the 842 reads are already covered by `.reads` closures (flag OFF).
This is the bulk of the recount's backend remaining ~1,400–1,650.

Registry state: every module below has `.reads`; `.writes` exists only as the
*safe subset* for orders, refunds, payroll, commissions, purchases, returns,
reconciliation, courier-settlement, inventory, warehouses, packing, dispatch.
**No writes closure at all**: payments, accounting, customer-credit,
opening-balances, stock, pos (headers explicitly say do not mint until money gate).
⚠️ Money/stock closures must mint **granular new keys** (e.g. `payments.create-verify`),
never extend the existing coarse `.writes` flag — that would flip safe writes and
money writes in one cohort step.

## Per-module census

`tx` = $transaction mentions; `raw/unsafe` = $queryRaw+$executeRaw / *Unsafe variants;
`float` = `Number(`/`toNumber(`/`parseFloat(` sites in non-drizzle prod code.

### Money

| Module | Sites R/W | tx | raw/unsafe | float | Pinned core (remaining) |
|---|---|---|---|---|---|
| orders | 241 = 171/70 | 14 | 5/1 | 99 | create, updateOrder, updateStatus+transitions, partial-return, payment proof/verify, add/removeItem, bulk status, dispatch/assign, cancelByCustomer, display-id minting, coupon `FOR UPDATE` (orders.service.ts:3281), referral/commission/journal/COD hooks, stock verify/apply |
| payments | 25 = 19/6 | 3 | 0/2 | 8 | create + verify, each: `SELECT … FROM "Order" FOR UPDATE` (payments.service.ts:301,522), ledger + journal posting, marginal-overpay customer-credit grant in same tx (:457) |
| refunds | 29 = 21/8 | 5 | 0/2 | 10 | create() full, approved/completed transitions (reject already converted); Order `FOR UPDATE` (:370), negative ledger + journal + order paymentStatus legs |
| accounting | 26 = 22/4 | 3 | 0/4 | 17 | createEntry/deleteEntry, payment-journal posting (dynamic-table `FOR UPDATE`, payment-journal.service.ts:592 — table name interpolated, allowlist needed in SQL port); 3 raw-unsafe aggregates in accounting.service.ts:222,260,305 (reads, tenant predicate fixed in dual-path only) |
| payroll | 39 = 30/9 | 4 | 0/0 | 28 | payslip generation + guard, setSalaryStructure, payment create/void, ledger create/approve (reviewed-status already converted) |
| commissions | 67 = 49/18 | 0* | 3/0 | 31 | engine recordTransition/qualify/reconcileThresholdCounters, reversal/earning create, legacy deleteRule (FK-cascades earning money); *no $transaction — atomicity via `pg_advisory_xact_lock` raw (commission-engine.service.ts:263), must verify tx wrapper upstream |
| customer-credit | 8 = 5/3 | 2 | 0/2 | 9 | grantFromOverpayment, spend/clamp; Order + CustomerProfile `FOR UPDATE` (customer-credit.service.ts:190,216), cross-service tx passed in from payments |
| opening-balances | 4 = 3/1 | 0 | 0/0 | 0 | setBalance debit/credit upsert — module's only write; smallest money closure in the census |
| purchases | 47 = 31/16 | 5 | 0/0 | 10 | create, items-bearing update (totals), createGrn/createGrnTx (stock posting + FIFO costing lots, **Serializable** :558-560), recomputeStatus, number generators |
| returns | 39 = 23/16 | 6 | 6/0 | 23 | create/createInner (counter + billing adjustment), restock/restore/markDamaged (stock exactly-once), upsertCourierReturn dedupe, return-guard restore; `pg_advisory_xact_lock(hashtext(orderId))` (returns.service.ts:1225) |
| reconciliation | 88 = 66/22 | 6 | 1/0 | 0 | advisory-lock stale-sweep + RUNNING check + run create (`pg_advisory_xact_lock(7272,6301)`, reconciliation-apply.service.ts:212), every per-row apply/fix-all/q8-settle stock write, counter upserts (finder reads + finish legs converted) |
| courier-settlement | 141 = 91/50 | 4 | 0/0 | 37 | import analyze/commit, finalize/discard/repair, adjustments, accounting posting, snapshot finalization (mapping/exceptions/activity/manual-match already converted) |

### Stock

| Module | Sites R/W | tx | raw/unsafe | float | Pinned core (remaining) |
|---|---|---|---|---|---|
| stock | 197 = 122/75 | 6 | 0/5 | 31 | **every** write: reserve/deduct/release/restore, cancel-return-stock (85 sites alone), order-stock-deduct, costing-lot FIFO (`FOR UPDATE OF l`, deliberately not SKIP LOCKED, costing-lot.service.ts:248), bin allocation `FOR UPDATE … ORDER BY id` + **Serializable** ×3 (stock.service.ts:1013,1613,2047), Product/Variant `FOR UPDATE … ORDER BY id` (:186,193), heal/reconciliation writes; caller-tx form of getAvailableStock |
| inventory | 67 = 53/14 | 7 | 5/2 | 13 | adjust/bulkAdjust/transfer/release, managed-ledger record (conditional mutation + FIFO lots), physical-inventory controller txs with `FOR UPDATE` (physical-inventory.controller.ts:125,133), Serializable transfer (:1075-1104), raw valuation aggregates (lowStock/valuation/managedStockValue) |
| warehouses | 41 = 26/15 | 0 | 0/0 | 0 | only updateBinLocation (bin move stock rows may reference) + delete guards pinned; rest converted — nearest to done |
| pos | 56 = 39/17 | 3 | 0/0 | 10 | sale completion tx (order + items + stockCycle/reservation/combo snapshot + payment creates + customerProfile updateMany), initiateTransfer, session open/close cash balances; no safe write exists (packet20 census) |
| packing | 44 = 34/10 | 2 | 1/0 | 0 | markDone/markHold (OrdersService.updateStatus tx span: status/stock/timeline), order `FOR UPDATE` (packing.service.ts:689); lock claim/prune/release converted |
| dispatch | 58 = 37/21 | 7 | 0/0 | 6 | create (courierAmount collectable + duplicate-flag unique), updateStatus/syncStatusFromCourier (stock decrement + courier external calls + exactly-once claim), assignToOrder/remove, cancel preview/sync writes |

## Decimal fields (schema.prisma: 68 models, 200 Decimal fields)

Money/stock-relevant, all `@db.Decimal(p,2)` unless noted:
Order 9 (subtotal…settlementDelta, 10,2), OrderItem 4, Payment 3
(amount/feeAmount/appliedCreditAmount), Refund 1, CustomerCreditEntry 1,
Dispatch courierAmount, PosSession 3 balances, Purchase 5 (12,2) + PurchaseItem 3
(10–14,2), Supplier 3 (14,2), GoodsReceiptNoteItem unitCost(12,2)/totalCost(14,2),
CostingLot unitCost(12,2)/totalCost(14,2) + Consumption/Restoration unitCost,
PhysicalInventoryLedger unitCost (12,2), JournalEntry/Line totalDebit/totalCredit/
debit/credit (14,2), OpeningBalance debit/credit (14,2), SalaryStructure 11,
Payslip 3 + PayslipItem + PayrollPayment + EmployeeEarning/Deduction,
CommissionRule/V2 3 each, CommissionLedgerV2 3, CommissionReversal(V2) 2 each,
CourierSettlementRow 8 (14,2) + Adjustment difference (14,2) +
FinanceRule residualThreshold/tolerance (12,2), Product/Variant/Combo prices (10,2,
stock valuation), Coupon/Discount value+cap (percentageCap 5,2 — division/percent path).
Quantities in stock are Int, not Decimal — stock risk is concurrency, not rounding;
costing lots are where stock meets Decimal.

## Exactly-once / idempotency inventory

Schema uniques that carry exactly-once (must survive as `ON CONFLICT`/P2002 mapping,
never check-then-insert): Order `@@unique([tenantId, idempotencyKey])` +
`[tenantId, displayId]`; Payment `[tenantId, transactionId, gatewayCode]` +
`[tenantId, providerPaymentId]`; Dispatch `[tenantId, courier, consignmentId]`;
journal `[tenantId, sourceType, sourceId]` (reversal = `<sourceType>_reversal` +
same source id) + `[tenantId, entryNo]`; CommissionEarning `[orderId, ruleId]`;
Payslip `[employeeId, periodKey]`; OpeningBalance `[accountId, periodId]`;
CostingLotConsumption `[referenceType, referenceId, costingLotId, type]`,
Restoration `[consumptionId, returnReferenceId]`; GRN `[tenantId, grnNumber]` +
`[tenantId, clientKey]`; purchase counter/invoice `[tenantId, invoiceNo]`;
OrderStockCycle `[orderItemId, cycleId]`, reservation allocations
`[reservationId, physicalInventoryId]` (×2 physical/combo); courier webhook
`[tenantId, courier, idempotencyKey]`/dedupeKey (dispatch sync input).
Counters (order/return/purchase display-id) are tx-bound minting — convert with
their owning create closure, never separately.
Advisory locks: commissions engine, returns (hashtext(orderId)), reconciliation
(7272,6301). All `pg_advisory_xact_lock` = tx-scoped, PgBouncer-safe (DEC-11 note:
session locks would not be). Lock-order discipline already present: stock locks
Product/Variant/bin rows `ORDER BY id`; FIFO lots in lot order, no SKIP LOCKED —
golden must prove no deadlock + no lot-skipping under concurrency.

## Raw unsafe (18 sites, all pinned paths)

orders 1 (coupon FOR UPDATE — code interpolated? No: parameterized $1, unsafe API
only), payments 2, refunds 2, customer-credit 2 (all Order/CustomerProfile
FOR UPDATE, parameterized), accounting 4 (3 aggregates + journal dynamic table
name — the only true interpolation; allowlist table names in port), stock 5
(Product/Variant/bin FOR UPDATE with generated placeholder lists + costing-lot),
inventory 2 (valuation aggregates with built SQL + params). Port rule: every one
becomes parameterized `tx.query` with `tenant_id=$1` added — several current
FOR UPDATE selects lock by `id` only, relying on RLS; explicit tenant predicate
changes lock scope subtly (cross-tenant id locks nothing vs locks row) and must be
golden-pinned, not assumed equivalent.

## bignumber.js integration points (DEC-13)

State: `src/common/finance/money.ts` exists (bignumber.js 11.1.5 pinned,
DECIMAL_PLACES=40, divMoney pins 20 sig digits HALF_UP, roundMoney once 2dp,
number input rejected, div-by-zero throws), golden 23/23 vs Prisma.Decimal —
**zero production callers** (grep: only its spec imports it).
Critical census finding: money arithmetic today is mostly **float** —
`Number(` conversions: orders 99, courier-settlement 37, commissions 31,
stock 31, payroll 28, returns 23, accounting 17, inventory 13, refunds 10,
purchases 10, pos 10, customer-credit 9, payments 8 (332 in scope incl. dispatch 6).
Only commissions (39 Decimal ops) and purchases (14) do real Decimal arithmetic.
So bignumber adoption is NOT a Decimal→BigNumber type swap; each closure must
decide per computation: (a) preserve current float result byte-for-byte
(round2(Number(...)) patterns), or (b) switch to exact money() — a behaviour
change needing Boss sign-off per closure, golden-pinned either way.
Integration points in order: 1) repository boundary — numeric columns already
travel `::text → Prisma.Decimal` in read paths; write paths pass
`moneyToString()` strings as parameters, never JS numbers. 2) Service maths —
replace `Number(x) op Number(y)` + round2 with add/sub/mul/divMoney + one
roundMoney at persist boundary; percent paths (coupon cap 5,2, commission %,
payroll deductions, courier residual/tolerance 12,2) are the division sites.
3) Response shaping — keep Decimal-compatible JSON string shape (moneyToString
already mirrors Prisma.Decimal JSON); DTO Number() fields stay Number() at the
edge only. 4) Aggregates — SQL SUM over numeric is exact; keep in PG, map ::text.

## Proposed closure split + packet order (DEC-4: money/stock last, tenant-core late)

Prerequisites (cautions tracker, due before first money/stock packet):
DEC-29 composite-FK DDL for money/stock tables + DEC29 corrupt-row scan run on
staging; updatedAt trigger sign-off; DEC-27 shadow/soak per closure; backup
RPO/RTO proof before production flip of any of these.

Foundation leaves first (called inside other modules' txs — must accept a
TenantTx and join the caller's tx, never open their own pool tx):
1. `accounting.journal-posting` (payment-journal + createEntry/deleteEntry)
2. `stock.reserve-deduct-restore` primitives (stock.service core + costing-lot FIFO)
3. counters/display-id minting pattern (proven once, reused by orders/returns/purchases)

Then by blast radius ascending:
4. `opening-balances.set-balance` (1 write — money-gate pilot)
5. `customer-credit.grant-spend` → `payments.create-verify` → `refunds.create-approve`
   (one chain: payments tx contains credit grant + journal)
6. `warehouses.bin-move` + `inventory.adjust-transfer` + physical-inventory
7. `purchases.create-grn` (stock posting + FIFO lots + supplier balance)
8. `packing.mark-done` + `dispatch.status-sync` (stock legs via foundation 2;
   courier external call must stay outside/after tx exactly as today)
9. `returns.create-restock` (advisory lock + billing + stock restore)
10. `reconciliation.apply-q8` (advisory gate + per-row stock writes)
11. `commissions.engine` (advisory lock, threshold counters, reversals)
12. `payroll.generate-pay` (payslip guard + payment/ledger/expense legs)
13. `courier-settlement.import-finalize` (import tx, finalize, adjustments, accounting)
14. `pos.sale-complete` (order+stock+payment+cash session in one tx)
15. `orders.create` + `orders.update-status` LAST (tenant-core: coupon lock,
    stock, commission/journal/referral hooks, display-id — touches every
    foundation above; converting it earlier would split txs across pools)

Estimate: ~500–600 pinned sites at money/stock pace (slower than 130–170/packet
safe-write rate; tx-closure grain, concurrency goldens) ≈ 5–8 packets after
prerequisites. Estimate, not commitment.

## Golden design per closure (embedded PG, twin-path)

Every closure: (1) zero-diff row state Prisma vs Drizzle on identical seed,
2-tenant isolation (cross-tenant id → not-found/no-lock), rollback on mid-tx
failure (no partial legs). (2) Money: boundary values 0.01 / 9,999,999.99 (10,2
max-safe) / 14,2 large, percent division, float-preserve vs exact-money
divergence pinned explicitly where Number() existed. (3) Exactly-once: replay
same idempotencyKey/transactionId/clientKey/sourceId → one row, P2002 shape
preserved; concurrent duplicate create race. (4) Concurrency: parallel txs on
same Order/Product/bin/lot rows — lock order, no deadlock, no oversell
(reserve > available), FIFO lot order preserved, Serializable retry behaviour
(purchases GRN, stock reserve, inventory transfer). (5) Advisory-lock closures:
second runner blocks/skips exactly as today (reconciliation RUNNING gate,
commission threshold, returns same-order). (6) Error parity: P2002/P2025 codes,
guard exception messages. (7) updatedAt/processedAt clock source pinned
(app vs DB clock divergence already seen in refunds reject).

## Open Boss calls

- Float-preserve vs exact-money per closure (biggest: orders totals, courier
  settlement residuals, payroll net, commission amounts) — recommend exact
  with golden-pinned deltas shown before flip, since float results are the bug
  class DEC-13 was approved to kill; but it changes historical-edge amounts.
- Accounting journal dynamic table name: allowlist vs per-table statements.
- FOR UPDATE tenant-predicate addition (lock-scope change) — approve as
  hardening with golden proof, or preserve id-only lock under RLS.
