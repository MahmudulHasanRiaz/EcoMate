# Auth staging-proof + scripts-retire prep — packet 40 batch F (2026-12-18)

Base `90d9bdae` (packet 39), copy `ecomate-drizzle-p39` →
`ecomate-drizzle-p40f`. All flags OFF, fail-to-Prisma exact.
**No push, no live DDL/deploy/flag flip, no shared registry/env edit,
staging/production untouched.** New env names
(`AUTH_STAGING_EXPECT_ADAPTER`, `AUTH_STAGING_PROOF_EVIDENCE`) are
operator-shell only, never service env — no compose/Portainer/.env
companion owed. SQL-first check: no new query path; prep SQL unchanged.

## Census re-verified

Auth residue **0 top-level `src/` delegates**; 68 Prisma OFF legs only
in `src/database/*` closures; 17 `internalAdapter` behind the single
`auth.adapter` seam; 7 closures default/garbled = all OFF; scripts
**56** delegate sites unchanged. Member index A still prep-only,
unapplied (no migration under `prisma/migrations/`, allowlist intact).

## Staging session-preservation/rollback harness v2 + runbook

`proof/staging-session-preservation.ts` hardened over 39 E:
- New `preflight` phase: env + full fresh boot line + `/health` only,
  no sign-in, state untouched; `AUTH_STAGING_EXPECT_ADAPTER` must match
  the attested adapter. Run after every restart before the real phase.
- Redacted evidence JSONL (`AUTH_STAGING_PROOF_EVIDENCE`, 0600,
  symlink refused): ts/phase/host/attested adapter/boot ts/token hash/
  expiry per PASS — never cookie/password/email. This is the fileable
  proof packet the PASS lines alone were not.
- Cookie-attribute fingerprint pin (state v2): canonical Set-Cookie
  names+attributes (values/expires/max-age excluded, deduped);
  HttpOnly required, Secure required on https; Drizzle-side fresh mint
  must match baseline byte-for-byte or proof fails.
- State parent dir must not be group/world-writable (live cookie).
- All 39 E guards retained (one closure at a time, boot-ts restart
  proof, tampered-cookie control, exact expiry, cleanup revocation).

`docs/STAGING-SESSION-PRESERVATION-RUNBOOK.md`: standalone executable
operator sequence (preconditions, exact commands incl. preflight,
7 PASS + 7 evidence records expected, abort/rollback matrix, evidence
packet, adapter-last/one-closure-at-a-time, Member A + scripts retire
as separate gates). Env companions for all 7 closures verified present
in compose/Portainer/`.env.example` (empty=OFF) — coordinator flip
needs no companion change. Staging run itself still owed (operator).

## Scripts-56 retire inventory (executable prep)

`docs/SCRIPTS-56-RETIRE-INVENTORY.md` +
`docs/prep/scripts-retire/MANIFEST.sha256` (15 files: 9 scripts,
4 lib, scripts tsconfig, migration-scripts test) +
`tests/auth-scripts-retire-inventory.test.ts` pinning file set,
hashes, census, and reference map.
**Correction to 33 D census:** scripts are absent from the auth-service
runner, but `apps/migration-runner/` copies them verbatim and runs
01→02→03, and CI builds it (`build-migration-runner`). Retire must
delete scripts + migration-runner + CI job together at DEC-26, after
Boss confirms no 05/05b/05c phone re-run owed and the archive copy
verifies against the manifest. No compose/Portainer service exists.

## Proof

- Unit both TZ (UTC + Asia/Dhaka identical): retire-inventory (4) +
  staging-proof (8) + residue p38f (5) + flags (6) + prep (12) =
  **35 pass, 0 fail** each TZ.
- Golden both TZ (embedded PG 17.4, sequential — parallel boots
  collide; default TMPDIR, `/dev/shm` staging breaks libpq):
  session-preservation **23 checks PASS** each TZ,
  member-index-A prep **24 checks PASS** each TZ.
- `tsc --noEmit` auth-service src exit 0; proof + changed/new tests
  strict typecheck exit 0; `sha256sum -c MANIFEST.sha256` all OK.
- Changed files only: harness, staging-proof test, new retire test,
  3 docs, manifest. Flags OFF = exact Prisma throughout.

## Remaining / Boss calls

Packet 40 approval; staging session sequence run by operator per
runbook (one closure at a time, adapter last); Member A approval +
staging catalog confirm; scripts-56 retire confirm (05/05b re-run?)
+ DEC-26 timing; DEC-27 soak + backup before production flip;
DEC-18/DEC-26 last. EcoMate-Web divergence: SaaS-only flag-off (DEC-19).
