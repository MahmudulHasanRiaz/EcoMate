# Staging journey checklist — Rust replace proof

Run only on `ecomate-staging` after all 4 Rust services are 1/1 healthy.
Never production. Record per step: timestamp (Asia/Dhaka), image digest,
request/response (secrets redacted), screenshot or body file, PASS/FAIL.
Any money mismatch or cross-tenant leak = STOP that area, report to Boss
(DEC-25 class), do not tick PARITY-LOG.

Preconditions: smoke.sh green; two staging tenants A and B with staff
logins; seed/catalog data present; rollback Node images recorded
(tenant/worker `ecomate-saas-backend:1ac3a2d`, saas
`ecomate-saas-platform-api:b006c3e`, auth `ecomate-saas-auth-service:29b7628`).

## 1. Login / session (auth last service)
- [ ] Tenant admin sign-in email+password → lands in admin, no loop.
  Evidence: final URL + session cookie name/flags (HttpOnly/Secure/Lax,
  host-only), get-session body (user id/email match).
- [ ] Reload + navigate 3 admin pages → session persists, no 401 flash.
- [ ] Email OTP sign-in (if enabled) → code arrives, verifies once,
  replay of same code fails. Evidence: mail timestamp, second-attempt error.
- [ ] Sign-out → staff route returns 401; sign back in works.
- [ ] Console (saas) operator login → console loads; wrong password rejected.
- [ ] Session from tenant A host not accepted as tenant B staff session.

## 2. Catalog
- [ ] Admin product list loads; create product (price e.g. 450.25) + variant.
- [ ] Storefront (tenant host) shows product, exact price string, draft
  product NOT visible publicly. Evidence: public JSON + admin JSON.
- [ ] Edit price → storefront reflects; delete/archive → disappears.

## 3. Order exact-money (poisha)
Use known fixture math and verify every field, 2dp strings:
- [ ] Guest COD order: 2 × 450.25 = subtotal 900.50; coupon/auto-discount
  case from pg-proof (10% → 90.05, shipping 60, coupon cap 60,
  total 810.45) or recompute fixture by hand BEFORE submitting.
- [ ] Response + admin order detail + DB row agree to the poisha:
  subtotal, discount, shipping, tax, total, due. Evidence: three captures.
- [ ] Coupon percent-cap boundary + free-delivery threshold edge orders.
- [ ] Order status advance (confirm → shipped) persists; invoice PDF opens.

## 4. Payment verify
- [ ] Manual payment record on order (PENDING, exact amount string) →
  verify → PAID exactly once; second verify does not double-credit.
- [ ] Self-approve attempt by creator → 403 (Node parity).
- [ ] Partial payment → due recomputes exact; overpay rejected/flagged per Node.
- [ ] Gateway settings read: credentials never returned (only key names /
  presence flags). Evidence: response body grep for secret = absent.

## 5. Stock / warehouse
- [ ] Stock adjust +3 → quantity and valuation change exact (Decimal).
- [ ] Order placement reserves/deducts per Node behavior; cancel restores.
- [ ] Warehouse create + duplicate slug → 409; cross-tenant warehouse id → 404.

## 6. Inbox + WebSocket
- [ ] Admin inbox loads conversations; open thread, send reply → persists.
- [ ] Second browser/session receives live message via WS without refresh
  (`/api/socket.io`, namespaces /tenant + /inbox). Evidence: timestamps
  both sides, WS frames if capturable.
- [ ] Unread counts correct per tenant; mark-read decrements once.
- [ ] Disconnect/reconnect → missed message replayed (DB resume), no dupes.

## 7. Worker job
- [ ] Worker logs show queues claimed/consuming (not health-only).
- [ ] Trigger a real job (e.g. order SMS/email relay, store-sync, import):
  enqueued → processed once → side effect visible (mail/SMS log, SyncRun row).
- [ ] Failing job retries with backoff, lands failed/DLQ state, no hot loop.
- [ ] Restart worker mid-idle → queues re-claimed, no lost/duplicated job.

## 8. Isolation probes (tenant A vs B) — all must hold
- [ ] B staff lists orders/products/customers → zero A rows.
- [ ] B GETs A's order/product/warehouse/payment by id → 404 (not 403 leak).
- [ ] B PATCH/DELETE A's resource by id → 404, A row unchanged (verify as A).
- [ ] Public storefront on B host shows only B catalog; A slug on B host → 404.
- [ ] Settings read as B shows B values; A secret-masked fields absent in B.
- [ ] Inbox: B cannot open A conversation id; WS room join for A denied.
- [ ] Unknown Host → no tenant resolution (403/404), never default tenant.

## 9. Billing / platform reads
- [ ] Console tenant list/detail, plan list (price exact), invoice list/PDF.
- [ ] Subscription state for staging tenant correct; payment-pending gate
  behavior matches Node for a pending tenant (if fixture exists).

## Sign-off
- [ ] All FAILs logged with evidence; fixes → one push per CI verdict →
  redeploy staging digest → re-run failed section only.
- [ ] PARITY-LOG ticks updated ONLY for modules with golden+isolation+
  money+p95 proof. State stays deployed-staging until then.
