# Golden diff — exact run instructions

Corpus: `landing/rust/parity/corpus/` — 51 cases (orders 12, catalog 9,
billing 8, analytics 7, auth 7, settlement 7, inbox 1). Harness:
`ecomate-parity` crate (`landing/rust/parity/README.md`). It diffs
status/body/headers/side-effects, normalizing only ids/timestamps/tokens;
money is never normalized. Exit 0 = all pass, 1 = diffs, 2 = usage/infra
(empty corpus = 2, never a fake pass). Write cases run only with
`--include-writes`, synthetic tenant only. Local harness was 51/51 in
wave 19 — that validated the harness, NOT Node parity.

## Replace-mode problem (read first)
Staging is REPLACE, not parallel (Boss 2026-12-22): once Rust is on
staging there is no live Node reference beside it. Options, in order:
1. **Before replace / during a rollback window:** capture Node side by
   running the harness with `--node` = Node staging and `--rust` = Rust
   staging only if both exist simultaneously (they do not in replace mode).
2. **Rollback-window capture:** temporarily redeploy Node tenant/saas/auth
   images on staging, run corpus against Node with `--json` and save the
   report as reference; redeploy Rust, run again, diff reports. Seed data
   must be identical for both runs (parity/SEED.md: tenant `parity-seed`,
   seed.json keys tenantHost/tenantId/staffCookie/productId/productSlug/
   couponCode/orderId/customerPhone/staffEmail/platformHost/
   platformCookie/invoiceId/proofId).
3. If neither window is taken, state plainly: golden vs Node NOT run;
   journey + isolation proof only. Never tick Golden in PARITY-LOG.

## Exact commands (from landing/rust/)
Read-only corpus, both sides reachable:
```bash
cargo run -p ecomate-parity -- \
  --node https://<node-staging-base> --rust https://<rust-staging-base> \
  --corpus parity/corpus --seed parity/seed.json --json \
  > proof-pack/golden-report.json; echo "exit=$?"
```
Per module while fixing:
```bash
cargo run -p ecomate-parity -- \
  --node https://<node-staging-base> --rust https://<rust-staging-base> \
  --corpus parity/corpus --module orders --seed parity/seed.json --json
```
Writes (synthetic `parity-seed` tenant ONLY) + DB side-effects:
```bash
cargo run -p ecomate-parity -- \
  --node https://<node-staging-base> --rust https://<rust-staging-base> \
  --corpus parity/corpus --seed parity/seed.json \
  --node-db <read-only-url> --rust-db <read-only-url> \
  --include-writes --json
```
Unknowns to fill at run time (not in docs): Node/Rust staging base URLs,
seed.json values (staging-only, never commit real cookies), DB URLs.
Any diff touching money or isolation = stop, report, no tick.
Record: report file, exit code, diff count per module, image digests,
seed tenant id — attach to PARITY-LOG update.
