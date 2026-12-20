# Auth session-preservation harness — packet 59 batch F (2026-12-18)

Base b602ad88 (packet 58) → copy `ecomate-drizzle-p59f`.
All 7 auth closures flag OFF, residue pin 0 (re-pinned green inside
the unit set: scripts-retire 56 + residue p38f + flags + prep).
**No push, no flag ON, no live DB/DDL, staging/production
untouched, no shared registry/env/compose/portainer edit.**
Harness is operator-side prep only; OFF = exact Prisma behaviour
unchanged (no `src/` change at all).

## Edge found + hardening in `proof/staging-session-preservation.ts`

Evidence record shape exactness, the one operator-side JSON
artifact whose fields were never pinned (boot line 45 F, state
44/47 F, counted bodies 55 F). Prior evidence lines were only
JSON-parsed + duplicate/escape-scanned (47/57/58 F), so lines no
harness phase ever wrote passed as harness JSONL and the next
phase appended its PASS into that packet:

- `{"result":"PASS"}` (the 47 F positive control itself),
  `{"result":"FAIL"}`, `123`, `null`, `[]`;
- a record smuggling a `cookie` field beside the real fields;
- cross-field shapes `evidence()` never constructs: baseline
  attesting drizzle, baseline with null token, preflight carrying
  a token, cleanup attesting an adapter/boot.

The only writer is `evidence()` in `runPhase` via
`appendEvidenceFile`, so the shape is exact (`isEvidenceRecord`):
8 keys, canonical `ts`, `result` PASS only (a FAIL line is never
harness-written), `url.host`-shaped host, canonical-or-null
`bootTs`/`expiresAt`, 64-hex-or-null `tokenSha256`, and the phase
cross-fields — preflight attests adapter+boot with no session,
baseline/verify-rollback pin prisma + token/expiry,
verify-drizzle pins drizzle + token/expiry, cleanup attests
neither adapter nor boot. `checkEvidencePath` refuses any prior
line that is not such a record (pre-mint, as before);
`appendEvidenceFile` refuses to write a record the next phase's
check would refuse. The 47/57/58 F synthetic evidence lines in
the unit test were corrected to real preflight records.

Reproduced red first (all six bogus lines above passed
`checkEvidencePath`).

Runbook updated: 59 F pin in the expected-outcome paragraph +
one abort-matrix row (evidence line is not a harness evidence
record).

## Proof (exact numbers)

- Harness unit (`auth-staging-session-proof`): **40/40 PASS**
  both TZ (was 39; +1 packet-59 test: one real record per phase
  appended + re-checked, 15 bogus/cross-field-broken lines
  refused beside a real record, bogus append refused with file
  untouched, bogus prior line refuses baseline pre-fetch).
- Unit set (staging-proof + scripts-retire-inventory + residue
  p38f + flags + prep): **68 pass, 0 fail** UTC and **68/0**
  Asia/Dhaka (was 67/67 in packet 58; retire 56 + residue 0 +
  7 closures OFF re-pinned green inside the set).
- Golden both TZ (embedded PG 17.4, `--test-concurrency=1`,
  `AUTH_DRIZZLE_GOLDEN=1`, per-file, `TMPDIR=/dev/shm`):
  session-preservation **47 checks**, auth-drizzle **309 checks**,
  Member-A prep **24 checks**, Member adjudication **19 checks**
  — UTC and Asia/Dhaka identical counts, all PASS, exit 0 each.
  (Harness-only change, golden surface untouched. Deps were
  installed into the copy for the run — npm workspace install
  hoisted to the copy root, `package-lock.json` content
  unchanged — and removed after; no `node_modules` in the
  delivered copy.)
- `tsc --noEmit` auth-service src exit 0; proof+changed test
  strict typecheck (`--ignoreConfig --strict --types node`)
  exit 0.

## Changed files (only these)

- `apps/auth-service/proof/staging-session-preservation.ts`
- `apps/auth-service/tests/auth-staging-session-proof.test.ts`
- `apps/auth-service/docs/STAGING-SESSION-PRESERVATION-RUNBOOK.md`
- `apps/auth-service/docs/DRIZZLE-P59F-AUTH-HARNESS.md` (this file)

## Remaining / Boss calls (unchanged from packet 58)

Packet 59 approval; operator runs the staging session sequence
per runbook (one closure at a time, adapter last); Member A
approval + staging catalog confirm; scripts-56 retire confirm +
DEC-26 timing; DEC-27 soak + backup before any production flip;
DEC-18/DEC-26 last.
