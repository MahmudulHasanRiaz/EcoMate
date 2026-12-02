-- Module-access marks for normal User Management toggles (multi-app
-- plan §4, Boss decision 2026-12-02): tenants without HR/employee
-- management mark Packing Assistant / POS Manager / Order Manager per
-- user. Values: 'packing' | 'pos' | 'orders'. Additive only; existing
-- rows default to no marks, which preserves current access exactly.

ALTER TABLE "User" ADD COLUMN "moduleAccess" TEXT[] NOT NULL DEFAULT '{}';
