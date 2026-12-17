# platform_secret role/pool — SQL prep only (P12-D, NOT applied)

Status: design/prep. No live DDL in this batch. Apply only at the
secret-purpose flip packet, staging first, after every secret leg
converts and the Prisma fallback for those legs is deleted (L3) —
revoking `platform_app` secret-column SELECT before then breaks
Prisma, which still reads passwordHash/tokenHash on the pinned legs.
Purpose GUC (`app.platform_purpose`, tx-local) + role grants =
defence in depth; neither alone is the boundary.

## Roles (golden grant shape)

```sql
-- Runtime roles: non-owner, NOBYPASSRLS, no DDL. Passwords via
-- secret manager / env only, never in this file or the repo.
CREATE ROLE platform_app    LOGIN NOBYPASSRLS;
CREATE ROLE platform_secret LOGIN NOBYPASSRLS;
CREATE ROLE platform_public LOGIN NOBYPASSRLS; -- public capture, INSERT-only
-- Migrator/owner stays separate; owner credentials never in runtime env.

REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM PUBLIC;
```

Column-level shape (the point of the split — one `platform_app`
role cannot express per-purpose column grants):

```sql
-- platform_app: everything EXCEPT secret columns.
-- (Enumerate non-secret columns per table in the flip packet's
-- generated grant script; shape shown for PlatformUser.)
GRANT SELECT (id, email, name, role, status, "avatarKey",
              "lastLoginAt", "mfaEnabledAt", "createdAt", "updatedAt")
  ON "PlatformUser" TO platform_app;
-- NO grant on: "passwordHash", "mfaSecret", "mfaPendingSecret",
-- "mfaRecoveryCodes" (values; presence/count reads move to
-- auth.identity/auth.read SQL that never selects them — those
-- expressions still need column privilege, so presence/count
-- legs run on platform_secret or via a security-barrier view;
-- decide in flip packet with golden 42501 proof).

-- platform_secret: ONLY the secret-bearing tables/columns its
-- purposes touch, nothing else.
GRANT SELECT, UPDATE ("passwordHash", "mfaSecret", "mfaPendingSecret",
  "mfaRecoveryCodes", "failedLoginCount", "lockedUntil", "lastLoginAt")
  ON "PlatformUser" TO platform_secret;
GRANT SELECT (id, email, name, role, status) ON "PlatformUser"
  TO platform_secret; -- identity/credential legs, safe columns
GRANT SELECT, INSERT, UPDATE ON "PlatformRefreshToken" TO platform_secret;
  -- tokenHash WHERE-bind only in code; grant is table-level here
  -- because rotation inserts whole rows.
GRANT SELECT, INSERT, UPDATE ON "PlatformUserInvite" TO platform_secret;
GRANT SELECT, INSERT, UPDATE, DELETE ON "SignupRequest" TO platform_secret;
GRANT SELECT, UPDATE ON "PlatformSetting" TO platform_secret;
  -- secret-key rows only by purpose/code; row-level split needs
  -- RLS policy on key — flip-packet decision, stated not assumed.
GRANT SELECT, INSERT, UPDATE ("verificationToken", "tlsStatus",
  status, "verifiedAt", "lastCheckedAt") ON "TenantDomain"
  TO platform_secret;
GRANT INSERT ON "AuditLog" TO platform_app, platform_secret;
-- AuditLog append-only: no UPDATE/DELETE for any runtime role.
REVOKE UPDATE, DELETE ON "AuditLog" FROM platform_app, platform_secret;
```

Table/column names above must be re-verified against
`prisma/schema.prisma` in the flip packet (this prep does not
claim catalog truth). Golden proof at flip: connect as each role,
assert 42501 on every forbidden column, assert allowed legs pass,
catalog-diff ACLs in CI (skill: prove role posture from catalog).

## Pool budget

Today: Prisma pool max 10 + Drizzle facade pool max 5
(`PLATFORM_DRIZZLE_POOL_MAX`) in one saas-api process. Adding the
secret pool must not grow the total silently:

- `platform_secret` pool: max 2 (login/refresh/invite are short
  txs; bcrypt/decrypt stay app-side outside the tx). Env:
  `PLATFORM_SECRET_DATABASE_URL`, `PLATFORM_SECRET_POOL_MAX=2`.
- Offset by reducing facade pool 5 -> 3 at flip, keeping
  process total at 15 until PgBouncer (DEC-11, post-migration,
  transaction mode) + `max_connections` budget across
  NestJS+Go+Rust is set. Secret txs never hold a client across
  bcrypt, mail, or central-auth HTTP.
- Facade routing at flip: purpose in PLATFORM_SECRET_PURPOSES ->
  secret pool, else app pool; pool choice derived from the
  minted context purpose only, never caller input. Startup
  asserts `current_user` per pool and refuses the wrong role.
- Flag-off today: no secret pool exists, 0 extra connections.
