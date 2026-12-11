-- Capacitor mobile distribution removed 2026-12-04 (Boss): Flutter apps
-- replace it, distributed via the landing /download page. Drop the build
-- history table. (The orphaned android_package_id_locked setting row is
-- left in place: harmless, and DELETE under FORCE RLS is not guaranteed.)
DROP TABLE IF EXISTS "MobileBuild";
