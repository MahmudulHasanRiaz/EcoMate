-- One-click collect profile fields: birthday + company on CustomerProfile.
-- Both nullable; no data rewrite, existing rows simply have none.
ALTER TABLE "CustomerProfile" ADD COLUMN "dateOfBirth" TIMESTAMP(3);
ALTER TABLE "CustomerProfile" ADD COLUMN "company" TEXT;
