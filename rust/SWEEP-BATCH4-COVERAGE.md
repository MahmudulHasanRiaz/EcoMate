# Sweep batch 4 coverage (wave 12 lane A)

Node evidence: main via GitHub connector, 84 files fetched, no 429.
SQL legs only; no live-DB proof this lane. tenant_id binds $n::uuid.
Parity-ticked: 0.

## Implemented 66/82, honest 501 16

| module | routes | implemented | honest 501 |
|---|---|---|---|
| departments | 5 | 5 | — |
| designations | 5 | 5 | — |
| expense_categories | 5 | 5 | — |
| access_presets | 5 | 5 | — |
| blocked_entries | 5 | 5 | — |
| reviews | 6 | 6 | — (bridge notify side effect not ported) |
| notifications | 6 | 5 + send partial | enabled-email dispatch (queue leg); missing/disabled writes exact failed log |
| order_sms | 6 | 6 | — (balance = real platform proxy) |
| job_applications | 5 | 3 | CV download/delete (private storage), Node checks first |
| tenant_domains | 6 | 6 | — (platform proxy exactly as Node) |
| hr_ledgers | 6 | 6 | — |
| hr_extra | 6 | 6 | — |
| rtn | 5 | 3 reads + gates | create closure, finalize mutation branches |
| billing (tenant) | 6 | 0 | platform billing proxy legs (named endpoints, validation exact) |
| tenant_subscription | 5 | 0 | platform proxy legs (named, validation exact) |

Note billing/tenant_subscription: Node itself is a pure platform
proxy; tenant_domains/order_sms-balance proxies were implemented,
billing/subscription proxies left 501 named — inconsistency to
close next wave by copying tenant_domains proxy pattern.

## Named gaps

- No live Postgres proof; column assumptions: expense/blocked/
  access-preset id text, sortOrder integer, expenseKind/blockType
  text, AccessPreset.permissions text[]; ledger type $4::text enum
  cast; profile display "User" (hr_extra) vs "UserProfile"
  elsewhere — reconcile at golden.
- POST returns 200 Json (pattern) vs Nest 201 on some creates.
- Wrong-typed JSON -> axum 422 vs class-validator 400 (pattern).
- expense_categories cache invalidation + dashboard publish absent.
- hr_extra overview monthStart UTC (Node server-local).
- tenant_domains network failure 502 (Node 500); correlation
  headers not ported.
- hr_ledgers actor now AuthUser extension (coordinator patch).
