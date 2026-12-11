-- Fix round item 4 (2026-12-08, Boss decision): make the existing pg_trgm
-- GIN indexes usable under FORCE ROW LEVEL SECURITY instead of dropping
-- them.
--
-- PROBLEM: every tenant table is FORCE RLS and the runtime role
-- `ecomate_app` is NOSUPERUSER NOBYPASSRLS. Postgres may only promote a
-- user qual to an index condition ahead of the RLS security qual when the
-- operator's function is LEAKPROOF. pg_catalog.textlike (LIKE, ~~) and
-- pg_catalog.texticlike (ILIKE, ~~*) ship NOT leakproof, so the planner
-- cannot use any of the 19 gin_trgm_ops indexes (User firstName/lastName/
-- email, CustomerProfile name/phone, Product sku/name/slug, ProductVariant
-- sku, Order displayId/guestName/courierConsignmentId/courierTrackingCode/
-- guestPhone, Dispatch consignmentId/trackingCode, InboxConversation
-- customerName/customerPhone/lastMessagePreview) for the Prisma
-- `contains` (ILIKE '%...%') searches they were built for. Verified on
-- disposable PG16 with FORCE RLS + NOBYPASSRLS app role + tenant GUC:
-- seq scan before this change, Bitmap Index Scan on the trigram index
-- after, with cross-tenant rows still invisible.
--
-- SECURITY ANALYSIS (why marking these two functions LEAKPROOF is safe in
-- this deployment):
-- - The only error textlike/texticlike(text, text) can raise is
--   "LIKE pattern must not end with escape character", which depends ONLY
--   on the pattern argument, never on the row value, and the message
--   contains no row data. (The 3-argument ESCAPE variant and its
--   "invalid escape string" error are NOT marked here.)
-- - In this codebase the pattern is always a bound parameter built from
--   the caller's own search term (Prisma `contains`/`startsWith`); no
--   query uses a table column as the LIKE pattern, and tenants have no
--   SQL access at all — only the backend connects, as `ecomate_app`,
--   with app.tenant_id set on the pool. A tenant therefore cannot craft
--   a pattern that errors based on another tenant's rows.
-- - Residual channel is timing only: an index scan touches matching
--   tuples of other tenants before the security qual filters them, so
--   response time can weakly hint at aggregate match counts. That is the
--   same class of channel already accepted for every leakproof equality
--   index (texteq etc. ship LEAKPROOF), and seq scans leak table-size
--   timing too. It cannot reveal row contents.
-- - Deliberately NOT marked: textregexeq/texticregexeq (~, ~*). No live
--   query runs a regex against a trigram-indexed column, regex errors
--   echo the pattern, and regex evaluation cost is attacker-controlled.
--   Minimal scope: LIKE/ILIKE only.
--
-- PRIVILEGE: ALTER FUNCTION ... LEAKPROOF requires superuser. Migrations
-- run via DATABASE_URL as POSTGRES_USER, the postgres image bootstrap
-- superuser (docker-compose.yml; tenant runtime uses TENANT_DATABASE_URL
-- as ecomate_app), so this applies on staging/production as-is. If a
-- future deployment migrates as a non-superuser (managed Postgres), this
-- migration warns loudly and succeeds WITHOUT the marking rather than
-- bricking boot — search then keeps working via seq scan exactly as
-- today, and an operator must run the two ALTER FUNCTION statements as
-- superuser once per database. resolve-failed-migrations.sh also
-- re-asserts the marking on every boot (ensure_trgm_leakproof), because
-- pg_dump/restore does NOT carry proleakproof for built-in functions: a
-- restored database would otherwise silently lose it.
--
-- REVERSAL: ALTER FUNCTION pg_catalog.textlike(text, text) NOT LEAKPROOF;
--           ALTER FUNCTION pg_catalog.texticlike(text, text) NOT LEAKPROOF;
-- (superuser; returns search to seq-scan-under-RLS, indexes stay in place).
--
-- No schema.prisma change: the indexes remain declared exactly as before;
-- this migration only flips a pg_proc flag, so there is no DDL drift for
-- `prisma migrate` to reconcile. Idempotent: re-running is a no-op.

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_roles
    WHERE rolname = current_user AND rolsuper
  ) THEN
    ALTER FUNCTION pg_catalog.textlike(text, text) LEAKPROOF;
    ALTER FUNCTION pg_catalog.texticlike(text, text) LEAKPROOF;
    RAISE NOTICE 'textlike/texticlike marked LEAKPROOF: pg_trgm GIN indexes are now usable under FORCE RLS';
  ELSE
    RAISE WARNING 'Migration role % is not a superuser: textlike/texticlike NOT marked LEAKPROOF. Trigram indexes stay unused under RLS (seq scan, as before). An operator must run as superuser: ALTER FUNCTION pg_catalog.textlike(text, text) LEAKPROOF; ALTER FUNCTION pg_catalog.texticlike(text, text) LEAKPROOF;', current_user;
  END IF;
END $$;
