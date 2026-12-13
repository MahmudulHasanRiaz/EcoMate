DROP INDEX IF EXISTS "PaymentMethod_isActive_visibility_sortOrder_idx";
ALTER TABLE "PaymentMethod" DROP COLUMN IF EXISTS "visibility";
DROP TYPE IF EXISTS "PaymentMethodVisibility";
