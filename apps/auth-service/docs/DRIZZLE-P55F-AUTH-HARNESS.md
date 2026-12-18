# Auth session-preservation harness — packet 55 batch F (2026-12-18)

Base 0797dc3d → copy `ecomate-drizzle-p55f`.
All 7 auth closures flag OFF, residue pin 0 (re-pinned green inside
the unit set: scripts-retire 56 + residue p38f + flags + prep).
**No push, no flag ON, no live DB/DDL, staging/production
untouched, no shared registry/env/compose/portainer edit.**
Harness is operator-side prep only; OFF = exact Prisma behaviour
unchanged (no `src/` change at all).

## Edge found + hardening in `proof/staging-session-preservation.ts`

Counted-response body key exactness, completing the 54 F sign-in
body pin. 54 F required the sign-in body's fields, but no counted
response pinned its exact top-level key set, so a proxy/wrong-app
body carrying the checked fields PLUS smuggled extras passed every
phase:

- `/health` `{status:'ok',db:'ok',adapter:'drizzle'}` — a
  smuggled adapter attestation beside the real fields (the real
  `src/server.ts` body is exactly `{status,db}`);
- sign-in `{redirect:false,token,user,url}` or an extra
  `session:{...}` — BA 1.7.30 returns `{redirect,token,url,user}`
  with `url` undefined (dropped by JSON.stringify) when no
  callbackURL is sent, so the real mint body is exactly
  `{redirect,token,user}`;
- get-session `{session,user,needsRefresh:true}` (only under
  `deferSessionRefresh`, which auth-options never sets), or a
  resolving body with NO `user` object at all — it resolved via
  the `session.userId` fallback in verify/cleanup; BA's session
  route always returns exactly `{session,user}` objects;
- sign-out `{success:true,url,redirect:true}` — the provider
  RP-logout shape; BA's `signOutResponse` drops `url`/`redirect`
  when undefined, the harness sends no callbackURL and the proof
  account has no provider account, so the real body is exactly
  `{success:true}`.

Inner session/user fields stay open (`parseSessionOutput`/
`parseUserOutput` + plugin fields, e.g. activeOrganizationId).
Get-session exactness is checked after the 43 F unresolved pin,
so `{}` / `{session:null,user:null}` keep their existing
fail-closed message; sign-out/health exactness after their
existing status/success pins. Failures keep state; a non-exact
mint self-revokes via the existing 44 F path.

Reproduced red first (smuggled-adapter `/health` passed baseline;
35 pass / 1 fail).

Runbook updated: 55 F pin in the expected-outcome paragraph +
one abort-matrix row (body key exactness).

## Proof (exact numbers)

- Harness unit (`auth-staging-session-proof`): **36/36 PASS**
  (was 35; +1 packet-55 test: health/sign-in/get-session/
  sign-out extra-key and missing-user bodies refused with
  state kept / mint self-revoked, exact-shape positive control).
- Unit set (staging-proof + scripts-retire-inventory + residue
  p38f + flags + prep): **64 pass, 0 fail** UTC and **64/0**
  Asia/Dhaka (was 63/63 in packet 54; retire 56 + residue 0 +
  7 closures OFF re-pinned green inside the set).
- Golden both TZ (embedded PG 17.4, `--test-concurrency=1`,
  `AUTH_DRIZZLE_GOLDEN=1`, per-file): session-preservation
  **47 checks**, auth-drizzle **309 checks**, Member-A prep
  **24 checks**, Member adjudication **19 checks** — UTC and
  Asia/Dhaka identical counts, all PASS, exit 0 each.
  (Harness-only change, golden surface untouched. First Dhaka
  attempt for 309/24/19 failed at `initdb` with `No space left
  on device` — parallel batches filled the 512M `/tmp` tmpfs;
  no assertion ran. Re-run once space freed: all PASS exit 0.
  Deps were symlinked from the packet-51f copy for the run and
  removed after; no `node_modules` in the delivered copy.)
- `tsc --noEmit` auth-service src exit 0; proof+changed test
  strict typecheck (`--ignoreConfig --strict --types node`)
  exit 0.

## Changed files (only these)

- `apps/auth-service/proof/staging-session-preservation.ts`
- `apps/auth-service/tests/auth-staging-session-proof.test.ts`
- `apps/auth-service/docs/STAGING-SESSION-PRESERVATION-RUNBOOK.md`
- `apps/auth-service/docs/DRIZZLE-P55F-AUTH-HARNESS.md` (this file)

## Remaining / Boss calls (unchanged from packet 54)

Packet 55 approval; operator runs the staging session sequence
per runbook (one closure at a time, adapter last); Member A
approval + staging catalog confirm; scripts-56 retire confirm +
DEC-26 timing; DEC-27 soak + backup before any production flip;
DEC-18/DEC-26 last.
