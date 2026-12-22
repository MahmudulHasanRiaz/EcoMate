-- Wave 9 disposable auth DB schema: Better Auth tables/columns the
-- Rust repo touches for user/session proof (crates/ecomate-auth/src/repo.rs).
-- role ecomate_app created cluster-wide in tenant.sql

CREATE TABLE "user" (
  id text PRIMARY KEY, name text, email text, "emailVerified" boolean NOT NULL DEFAULT false,
  image text, "createdAt" timestamptz NOT NULL DEFAULT now(),
  "updatedAt" timestamptz NOT NULL DEFAULT now(),
  "twoFactorEnabled" boolean NOT NULL DEFAULT false,
  "phoneNumber" text, "phoneNumberVerified" boolean NOT NULL DEFAULT false,
  "platformRole" text, role text, banned boolean NOT NULL DEFAULT false,
  "banReason" text, "banExpires" timestamptz);
CREATE TABLE session (
  id text PRIMARY KEY, "expiresAt" timestamptz NOT NULL, token text NOT NULL UNIQUE,
  "createdAt" timestamptz NOT NULL, "updatedAt" timestamptz NOT NULL,
  "ipAddress" text, "userAgent" text, "userId" text NOT NULL,
  "activeOrganizationId" text, "impersonatedBy" text);
CREATE TABLE account (
  id text PRIMARY KEY, "accountId" text NOT NULL, "providerId" text NOT NULL,
  "userId" text NOT NULL, password text,
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  "updatedAt" timestamptz NOT NULL DEFAULT now());

GRANT USAGE ON SCHEMA public TO ecomate_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ecomate_app;

INSERT INTO "user" (id,name,email,"emailVerified") VALUES
 ('user-1','Proof User','Proof@Example.com',true);
INSERT INTO account (id,"accountId","providerId","userId",password) VALUES
 ('acc-1','user-1','credential','user-1','proof-hash-placeholder');
