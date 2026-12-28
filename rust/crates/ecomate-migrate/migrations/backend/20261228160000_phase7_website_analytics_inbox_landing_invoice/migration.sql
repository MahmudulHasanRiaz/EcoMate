-- Multiple EcoMate Website — Phase 7 (TENANT DB): analytics /
-- inbox chat / landing / invoice-packing source-website tags.
-- Additive + idempotent; safe to re-run. Requires Phase 1
-- (20261227193000) first. Dark until WEBSITE_COMMERCE_ENABLED:
-- no code references these columns while the flag is off.
--
-- Slug uniqueness scope (explicit, Boss-approved plan):
--   * LandingPage slug unique per (tenant, website) when
--     assigned, and unique per tenant among unassigned
--     (website_id NULL = works without a website) rows. The
--     same slug may exist on two different websites.
--   * If pre-existing duplicates violate this, index creation
--     fails loudly (Phase 1 pattern) instead of silently
--     picking a winner; resolve duplicates, then re-run.

-- 1. Invoice/packing logo snapshot (name snapshot is Phase 1).
--    Snapshotted at order-create from the source website's
--    store_logo (WebsiteSetting, else General) so invoices
--    render the source identity after rename/delete.
ALTER TABLE "Order"
  ADD COLUMN IF NOT EXISTS website_logo_snapshot text;

-- Historical orders: logo snapshot from the current General
-- store_logo where a website tag already exists (Phase 1
-- backfill) and no snapshot was taken. Best-effort label only;
-- never overwrites a real snapshot.
DO $$
DECLARE t uuid;
BEGIN
  ALTER TABLE "Order"         NO FORCE ROW LEVEL SECURITY;
  ALTER TABLE "SystemSetting" NO FORCE ROW LEVEL SECURITY;
  FOR t IN SELECT DISTINCT tenant_id FROM "Order"
           WHERE website_id IS NOT NULL AND website_logo_snapshot IS NULL
  LOOP
    PERFORM set_config('app.tenant_id', t::text, true);
    UPDATE "Order" o
    SET website_logo_snapshot = (
      SELECT value FROM "SystemSetting"
      WHERE tenant_id = t AND key = 'store_logo')
    WHERE o.tenant_id = t
      AND o.website_id IS NOT NULL
      AND o.website_logo_snapshot IS NULL;
  END LOOP;
  ALTER TABLE "Order"         FORCE ROW LEVEL SECURITY;
  ALTER TABLE "SystemSetting" FORCE ROW LEVEL SECURITY;
END $$;

-- 2. Inbox conversation website tag (website live chat only;
--    Messenger/Instagram/WhatsApp/TikTok rows stay NULL).
ALTER TABLE "InboxConversation"
  ADD COLUMN IF NOT EXISTS website_id uuid,
  ADD COLUMN IF NOT EXISTS website_name_snapshot text;

CREATE INDEX IF NOT EXISTS "InboxConversation_tenant_website_idx"
  ON "InboxConversation" (tenant_id, website_id);

-- Backfill existing website-chat conversations to the tenant's
-- deterministic default website (Phase 1 id formula), with the
-- current store name as snapshot. Only untouched WEBSITE rows.
DO $$
DECLARE t uuid; store_name text;
BEGIN
  ALTER TABLE "InboxConversation" NO FORCE ROW LEVEL SECURITY;
  ALTER TABLE "SystemSetting"     NO FORCE ROW LEVEL SECURITY;
  FOR t IN SELECT DISTINCT tenant_id FROM "InboxConversation"
           WHERE channel::text = 'WEBSITE' AND website_id IS NULL
  LOOP
    PERFORM set_config('app.tenant_id', t::text, true);
    SELECT value INTO store_name FROM "SystemSetting"
    WHERE tenant_id = t AND key = 'store_name';
    UPDATE "InboxConversation"
    SET website_id = md5(t::text || ':default-website')::uuid,
        website_name_snapshot =
          COALESCE(website_name_snapshot, store_name)
    WHERE tenant_id = t
      AND channel::text = 'WEBSITE'
      AND website_id IS NULL;
  END LOOP;
  ALTER TABLE "InboxConversation" FORCE ROW LEVEL SECURITY;
  ALTER TABLE "SystemSetting"     FORCE ROW LEVEL SECURITY;
END $$;

-- 3. Landing slug uniqueness per website / unassigned scope.
CREATE UNIQUE INDEX IF NOT EXISTS "LandingPage_tenant_website_slug_uidx"
  ON "LandingPage" (tenant_id, website_id, slug)
  WHERE website_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS "LandingPage_tenant_unassigned_slug_uidx"
  ON "LandingPage" (tenant_id, slug)
  WHERE website_id IS NULL;
