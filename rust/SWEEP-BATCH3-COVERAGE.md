# Sweep batch 3 coverage (wave 11 lane A)

Node evidence: main 69d487c via GitHub connector (no 429 this lane).
SQL legs only; no live-DB proof this lane. tenant_id binds $n::uuid.

## Implemented 50/63

| module | routes | implemented | honest 501 |
|---|---|---|---|
| referrals | 10 | 9 | leads/{id}/convert (coupon/reward minting money closure) |
| security_dashboard | 9 | 9 | — |
| shipping | 8 | 8 | — |
| tenant_backup | 8 | 4 | create (enqueue options + archive worker), restore, remove (storage delete), download (storage stream) |
| job_postings | 7 | 6 | {slug}/apply (multipart CV + storage) |
| provisioning | 7 | 3 | provision (bootstrap seeding), rollback, purge (storage+queue), owner-password-reset (OTP mail); all guard+validate first |
| returns | 7 | 4 | create, mark-received, mark-damaged (stock/money closures) |
| store_locations | 7 | 7 | — |

## Named gaps (not silent)

- No live Postgres proof; column-type assumptions to verify on the
  disposable-PG harness: shipping option id + Order.selectedShipping
  OptionId (uuid binds), store-location / referral / lead / job id
  (text binds, Node randomUUID), SecurityRetentionPolicy.tenant
  ($1::uuid::text), BackupJob columns, Return/Refund enum casts.
- shipping: notifyBridgeConfigChanged (bridge config invalidation)
  not ported — no seam in ShippingState yet.
- tenant_backup lock: recordActivity audit leg not ported.
- job_postings: careers feature check reads TenantContext record;
  when record/features absent the guard meta still enforces the
  admin_hr_careers key, parent-feature message may differ.
- security_dashboard summary redisStatus "connected" hardcoded
  exactly as the Node drizzle path does.
- referrals claim recent-limit window uses UTC wall compare.
- provisioning export row order: Node has no ORDER BY; same here.
  Chunk ctid cursor matches Node.
- Money: totalReward / refund amount / order total trim_scale text
  (Prisma.Decimal JSON shape); poisha caps exact integers.
