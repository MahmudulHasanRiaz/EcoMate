-- gorust-audit-c: global search matches CustomerProfile.email with
-- ILIKE '%q%', but only name/phone have pg_trgm GIN indexes
-- (0001_saas_baseline + 20261207120000). Without this, every global
-- search seq-scans CustomerProfile for the email branch — at
-- thousands of tenants that table is the whole platform's customers
-- (RLS filters after the scan). Additive only.
CREATE INDEX IF NOT EXISTS "CustomerProfile_email_trgm_idx"
  ON "CustomerProfile" USING GIN ("email" gin_trgm_ops);
