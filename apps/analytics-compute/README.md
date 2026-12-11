# analytics-compute — Rust pure compute core for EcoMate analytics

Pure Rust port of the business-analytics compute layer. **Decimal
arithmetic throughout — never float for money.** No DB access, no Nest
wiring, no I/O: the crate takes plain inputs and returns plain results,
so it is unit-testable in isolation and callable from Node.js through
the napi-rs binding (feature-gated) or from any future Go/Rust service.

## What is ported (TS source → Rust module)

| TS source | Rust module | Functions |
|---|---|---|
| `business-analytics/metric-contract.ts` (783 lines) | `src/metric.rs` | Status vocabulary (`is_final_status`, `recognition_group`, `is_revenue_recognised`, `resolve_conditional_recognition`), `resolve_revenue_event`, `resolve_return`, `resolve_partial_recognition`, `classify_refund(s)`, `has_double_reversal`, `allocate_discount`, `cogs_line_state`, `fulfillment_cost_state`, `payment_fee_state`, `marketing_period_cost`, `marketing_identity_totals`, `compute_doi`, `classify_movement`, `infer_delivery_charge_retained`, bridge (`compute_contribution_profit`, `compute_fulfillment_margin`, `compute_total_business_contribution`, `compute_net_profit`, `compute_operating_profit`, `compute_net_profit_from_ledger`), `compute_margin` |
| `common/finance/return-impact.ts` | `src/return_impact.rs` | `parse_return_damage`, `compute_received_return_impact`, `received_return_quantities`, `received_return_value` |
| `business-analytics/analytics-pnl.service.ts` (pure part) | `src/pnl.rs` | `compute_pnl`, `compute_pnl_parallel`, `summarise_expenses`, `cogs_gap_reason`, `ladder_gap_reason` |
| `business-analytics/analytics-fulfillment.service.ts` (pure part) | `src/fulfillment.rs` | `settle_order`, `compute_fulfillment`, `assert_no_revenue_leak` (R11) |
| `business-analytics/settlement-source.ts` | `src/settlement.rs` | `collection_kind_of`, `actual_cod_settlement`, `cod_collection_for`, `unavailable_cod_collection` |
| `business-analytics/analytics-marketing.service.ts` (pure part) | `src/marketing.rs` | `aggregate_source_revenue`, `compute_segment_revenue`, `compute_unrecognised_spend` |

Deliberately NOT ported (stays in TypeScript): all DB reads (Prisma
`findMany` cohort loads, `loadSettlements`, `buildSettlementSource`),
the Nest services/controllers/DTOs, the cache envelope, and
`metric-contract.ts` itself (the TS contract is the definition — this
crate mirrors it, it does not replace it). No naive SQL `SUM` for
`computePnl`/`allocateDiscount` anywhere: the ladder math lives here,
in Rust, exactly as specified.

## Exactness — where the old float code drifted, and what this port does

- **Money is `rust_decimal::Decimal`.** The TS code sums `Number(o.total)`
  in float with `round2 = Math.round((n + EPSILON) * 100) / 100`, which can
  drift by a paisa per accumulation (the reconciliation R-checks exist to
  catch it). The only cent-exact TS path was `allocateDiscount` (integer
  cents); this crate makes that the only path. `round2` here is
  `round_dp_with_strategy(2, MidpointAwayFromZero)` — the "round half up"
  receipts use (`round_dp` alone is banker's rounding).
- **`allocateDiscount` leftover-cent rule, reproduced cent-for-cent:**
  proportional shares in integer cents, floors, largest-remainder
  distribution with a stable sort (ties keep line order, matching V8's
  stable `Array.sort`), the `k < order.len() * 2` bonus-loop cap, and the
  per-line clamp to line gross. One deliberate difference: TS floors
  `raw + 1e-9` in `f64` to guard float dust (a true-integer raw landing at
  `59.99999999999999`); `Decimal` division is exact, so a true-integer raw
  is exactly integral here and the epsilon is unnecessary.
- **Kept-share rounding.** Partial-delivery kept shares (`kept / qty`)
  are repeating decimals for shares like 1/3. A test caught this during
  the port: `1500 × (1/3)` came out `499.999…95` in `Decimal` where the TS
  float happened to land on exactly `500`. Every *money product* of a kept
  share (kept gross/net, partial return value, add-on COGS share) and of
  an add-on per-unit spread in the return-impact walk is therefore rounded
  to the paisa (half away from zero) at the per-line level. Ratios
  (`actualPct`, margins, `recognitionRate`) are NOT money and keep full
  `Decimal` precision.
- **Classification reproduced exactly**, including the traps:
  `findPartialTransition` returns the LAST `Partial` entry in *array
  order*, not the latest-dated one; a return dated outside the range still
  makes a later refund informational (D7 `was_returned` is date-based, not
  range-based); a whole-order reversal suppresses item-level return
  deductions (R12) regardless of range; partial-recognised orders' refunds
  are informational only (the refund branch keys on `rev.recognised`, not
  on `recognised_ever`); later-damage expense lands in the damage period
  even when the order is not in the cohort; `|codPosition| ≤ 0.01` is the
  fully-settled boundary for claiming DCR.
- **Errors instead of throws.** TS throws (`Unknown order status`,
  inverted marketing period, invalid DOI input) become `Err(ComputeError)`;
  the adapter converts them back into thrown errors.

## Parallelism (Rayon)

`compute_pnl_parallel` shards the order cohort with the recommended
`fold` + `reduce` shape: per-thread `PnlAccum` accumulators, merged by
field-wise addition. The merge is associative with `PnlAccum::default()`
as the identity, and `Decimal` addition of 2dp money values is exact (no
rounding, unlike `f64` summation, whose grouping changes the result) —
so the parallel output is **identical** to the sequential output, not
merely close, and the test suite asserts `compute_pnl_parallel ==
compute_pnl` on a 600-order mixed cohort. No shared mutable state, no
`Mutex`. Cohorts below 512 orders run sequentially and `with_min_len(64)`
keeps split granularity coarse, so small reports pay no scheduling
overhead. Rayon threads only ever touch owned data — no JS values cross
into them (matters for the napi binding).

## Node.js boundary

- `src/boundary.rs`: `PnlInput` JSON → `PnlResult` JSON. Money crosses
  as **strings** (`"1000.00"`), never JSON numbers — `rust_decimal`
  serializes `Decimal` as a string by default and the `serde-float`
  feature (lossy `f64`) is deliberately NOT enabled. Dates are RFC 3339
  strings; `PnlInput.range` is `[start, end]`.
- `src/napi.rs` (Cargo feature `napi`, off by default): napi-rs binding.
  Per current napi-rs guidance: coarse-grained single-call cohort input;
  CPU work as an `AsyncTask` on libuv's worker pool (never blocking the
  event loop, never a sync-compute `async fn` occupying a Tokio worker);
  errors as `napi::Result` → rejected `Promise`; `catch_unwind` so a
  panic rejects instead of unwinding across Node-API; only owned `String`
  data crosses the thread boundary.
- `apps/backend/src/business-analytics/analytics-compute-rs.adapter.ts`:
  the NestJS side. Loads the native binding lazily (env
  `ANALYTICS_COMPUTE_NATIVE_PATH`, then `@ecomate/analytics-compute`,
  then local `.node` candidates) and falls back to the injected JS
  `computePnl` when it is absent or fails — the backend boots and serves
  correct P&L with or without the native artifact. The JS fallback is
  injected (`createPnlComputeEngine(computePnl)`) rather than imported,
  so there is no service → adapter → service runtime cycle. Includes
  `comparePnlResults` (exact on money, 1e-9 relative tolerance on ratios)
  for the rollout parity check.

## Build, test, lint

Toolchain: rustup stable **1.100.1** (installed in this VM with
`rustup-init -y --profile minimal`; `cargo`/`rustc` were not on PATH
before this piece — see "Toolchain note" below). `rust_decimal` is
pinned to the **1.x** line deliberately: upstream `main` is an unstable
2.0 rewrite, while 1.x is still patched.

```sh
cargo test                  # pure core, no Node-API dependency
cargo test --features napi  # + napi binding compiles
cargo clippy --all-targets
cargo fmt --check
```

Verified in this VM (2026-12-08): **cargo test 59 passed / 0 failed**
(also 59/59 with `--features napi`); **cargo clippy --all-targets: 0
warnings**; `cargo fmt --check` clean; `cargo check --features napi`
passes. Tests mirror the TS spec fixtures in
`business-analytics/__tests__/` (`metric-contract.spec.ts`,
`analytics-pnl.spec.ts`, `analytics-pnl-received-returns.spec.ts`,
`analytics-fulfillment.spec.ts`, `analytics-marketing.spec.ts`,
`metric-contract-partial.spec.ts`) plus edge cases (partial recognition,
return reversals, discount-allocation leftovers incl. the `[1,1,1] @ 1 →
[0.34, 0.33, 0.33]` third-cent split, zero-item orders, undated
deliveries, cross-period returns).

Toolchain note: `cargo test` previously could not run here at all (no
Rust toolchain in the VM). rustup was installed from
`https://sh.rustup.rs` during this piece; if a fresh machine lacks it,
install the same way, then `rustup default stable` (the minimal profile
does not include clippy/rustfmt — `rustup component add clippy rustfmt`).

## Native build & packaging (wired 2026-12-09)

The `.node` artifact ships **inside the backend image** — there is no
npm package. Current napi-rs v3 setup: `crate-type = ["cdylib", "rlib"]`
in `Cargo.toml`, `build.rs` calling `napi_build::setup()` (feature-gated,
`napi-build` 2.x as an optional build-dependency), `napi`/`napi-derive`
3.x behind the `napi` Cargo feature, release profile stripped (no LTO —
build-time cost measured, gain negligible here) with panic=unwind (required by the `catch_unwind` boundary — never
`panic = "abort"`).

```sh
# Local build + load check (host platform):
cargo build --release --locked --features napi
cp target/release/libanalytics_compute.so analytics-compute.node   # .dylib on macOS
ANALYTICS_COMPUTE_NATIVE_PATH=$PWD/analytics-compute.node \
  npx jest analytics-compute-rs-parity   # from apps/backend
```

Why no `@napi-rs/cli`: the CLI is npm packaging/loader tooling
(per-platform optional packages, generated `index.js` loader). This is a
single-platform internal artifact baked into one image and `require()`d
directly by the adapter, so cargo's cdylib output renamed to `.node` is
the whole packaging step — and keeping a `package.json` out of this
folder keeps it out of the npm workspaces graph (same precedent as
`apps/inbox-intake`). If the addon is ever published or multi-platform,
adopt the CLI + loader then.

Wiring:

- `apps/backend/Dockerfile` `analytics-native` stage
  (`rust:1.100.1-alpine`, musl to match the `node:*-alpine` runner —
  a glibc `.node` would not load there) builds
  `cargo build --release --locked --features napi`; the runner copies
  the artifact to `/app/analytics-compute/analytics-compute.node`, sets
  `ANALYTICS_COMPUTE_NATIVE_PATH`, and a native-load gate `require()`s it
  and computes a one-order P&L through both entry points — a broken
  artifact fails the image build, pre-deploy. On the arm64 self-hosted
  runner the stage builds emulated for linux/amd64 (cache mounts keep
  repeats incremental).
- CI `rust-quality` job (`.github/workflows/ci.yml`, gated like
  `build-backend`, which now needs it): fmt, clippy `-D warnings`
  (core + napi), `cargo test` (core + napi), release `.node` build +
  Node load smoke.
- Runtime: the adapter logs one line when the native binding loads and
  one warn when it falls back to JS, so staging logs prove which engine
  serves P&L. JS fallback is permanent, not a migration shim.
- Parity: `apps/backend/src/business-analytics/__tests__/analytics-compute-rs-parity.spec.ts`
  — Rust vs JS on real-shape cohorts (discount leftover cents, partial,
  received-return damage, return/refund crossover, COD, fees,
  marketing/expenses, empty), exact on money; skips when no native
  binding is loadable, fallback cases always run.

## Layout

```text
apps/analytics-compute/
  Cargo.toml            # rust_decimal 1.x, serde, chrono, rayon; napi optional, cdylib+rlib
  build.rs              # napi_build::setup(), gated on the napi feature
  Cargo.lock
  README.md             # this file
  src/lib.rs            # module map + port table
  src/metric.rs         # the metric contract
  src/return_impact.rs  # received returns / damage
  src/pnl.rs            # computePnl (+ parallel) / expenses / gap reasons
  src/fulfillment.rs    # settleOrder / computeFulfillment / R11
  src/settlement.rs     # COD settlement seam
  src/marketing.rs      # source revenue / segments / unrecognised spend
  src/money.rs          # Decimal helpers (cents, round2)
  src/time.rs           # ISO timestamp parsing (unparseable → None)
  src/error.rs          # ComputeError (TS throws as Err)
  src/boundary.rs       # JSON in/out for Node.js
  src/napi.rs           # napi-rs binding (feature `napi`)
```
