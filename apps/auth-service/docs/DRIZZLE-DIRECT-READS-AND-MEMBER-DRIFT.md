# Auth direct-reads closure + Member index drift adjudication prep (packet 34 batch E)

Date: 2026-12-17. Flag OFF everywhere; nothing here authorizes a flip.
No DDL applied, no push by this batch.

## Closure `auth.direct-reads`: 14 sites wired, OFF = exact Prisma

`src/database/direct-reads.ts` (10 read shapes) now serves the direct
Better-Auth-table reads that bypass the adapter seam:

| File | Sites | Shapes |
|---|---|---|
| `impersonation-handoff.ts` | 2 | member triple (org+user+owner), org by id |
| `impersonation-issue.ts` | 3 | org by id, earliest owner, user by id |
| `social-handoff.ts` | 4 | org slug, user by id ×2, member id |
| `sms-sender.ts` | 2 | user id by phone, member id |
| `server.ts` | 2 | user / user-id by insensitive email |
| `auth-options.ts` | 1 | user by email |

Top-level `src/` direct delegates: 62 → 48 (census pin updated).
Remaining 48 = `internal-routes.ts` + `org-limits.ts` writes/reads
incl. 3 `$transaction` closures — those convert whole-tx or not at
all, never leaf-split across pools. Adapter-internal BA CRUD stays
behind `auth.adapter`; service tables behind their 3 closures.

Semantics: OFF issues the exact former Prisma delegates, 0 new
connections. ON uses the scoped pool, parameterized builder only.
Insensitive email = ILIKE with `% _ \` escaped (equals, not pattern).
Owner pick keeps `createdAt ASC` only (no added tiebreaker —
equivalence first). Flag ON without `AuthDrizzleDb` throws.

**Companion owed by coordinator (not edited in batch E):**
`AUTH_DRIZZLE_CLOSURE_AUTH_DIRECT_READS` (empty = OFF) in root
`.env.example`, `apps/auth-service/.env.example`, `docker-compose.yml`
(auth-service env), `portainer/portainer-stack.json`. Until it lands,
the closure is reachable only via `AUTH_DRIZZLE_CLOSURES` list.
After companions land, extend `scripts/drizzle-drift-check.mjs`
registry↔env completeness to the auth closures (pins + SQL-first
bans already extended to auth-service in batch E).

## Scripts 56: retire census re-confirmed

Re-measured 2026-12-17: 56 delegate sites (37 read / 19 write) +
1 `$transaction` + 1 `$executeRawUnsafe` across
`apps/auth-service/scripts/` (01:24, 02:12, 03:9, 04:5, 05:4, 05b:2,
05c/seed/verify/lib:0) — identical to packet 33 batch D census.
Recommendation stands: **retire at DEC-26, do not convert**; Boss
confirm no phone backfill (05/05b/05c) re-run is owed before then.

## Member `@@index([organizationId, userId])` drift — adjudication prep

Facts (verified in mirror, packet 34 E index-drift gate):
- `prisma/schema.prisma` Member declares `@@index([organizationId])`,
  `@@index([userId])`, `@@index([organizationId, userId])`.
- Migration history creates only `member_organizationId_idx` +
  `member_userId_idx` (init); index-hygiene migration does not add
  the composite. Golden catalog pin asserts composite absent live.
- Drizzle `src/database/schema.ts` follows live DDL (no composite).
- Query shape is real: member-by-(org,user) lookups run in
  social-handoff, sms-sender, impersonation, org-limits,
  internal-routes. The single-column org index serves them today;
  composite would serve them better at scale. No uniqueness is
  implied (duplicate member rows are not prevented by this index).

Options (Boss/coordinator decides; prep SQL only, NOT applied):

A. **Add the index (recommended)** — declared intent + real query
   shape; small table, cheap build. Prisma migration (DDL owner
   today) with concurrent build on staging first:

   ```sql
   -- migration.sql (Prisma owner; run staging first, verify catalog)
   CREATE INDEX CONCURRENTLY IF NOT EXISTS "member_organizationId_userId_idx"
     ON "member" ("organizationId", "userId");
   ```
   Note: `CREATE INDEX CONCURRENTLY` cannot run inside a transaction
   block — Prisma migrations wrap in tx by default; use a
   non-transactional migration step or plain `CREATE INDEX` in a
   low-traffic window (member table is small). Then add the index
   to Drizzle schema.ts, remove the drift allowlist entry, and
   update the golden pin to assert presence.

B. **Drop the `@@index` declaration** — schema then matches live
   DDL; zero DDL risk; loses the composite optimisation and the
   declared intent. Remove allowlist entry + schema.ts drift comment.

Either way: resolve before DDL ownership moves (Gate B adoption
diff must be empty-or-allowlisted per DB), and remove the
`scripts/drizzle-drift-allowlist.json` entry (expires 2027-02-01)
in the same change.
