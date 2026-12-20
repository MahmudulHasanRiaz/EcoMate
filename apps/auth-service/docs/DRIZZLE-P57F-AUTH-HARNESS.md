# Auth session-preservation harness — packet 57 batch F (2026-12-18)

Base 09b7e394 (packet 56) → copy `ecomate-drizzle-p57f`.
All 7 auth closures flag OFF, residue pin 0 (re-pinned green inside
the unit set: scripts-retire 56 + residue p38f + flags + prep).
**No push, no flag ON, no live DB/DDL, staging/production
untouched, no shared registry/env/compose/portainer edit.**
Harness is operator-side prep only; OFF = exact Prisma behaviour
unchanged (no `src/` change at all).

## Edge found + hardening in `proof/staging-session-preservation.ts`

Duplicate JSON keys in the operator-side JSON, completing the
56 F counted-body scan. The boot-log attestation line, the
state file and prior evidence JSONL lines were still parsed
last-wins, so a repeated key collapsed to the exact key set
with the passing value before any pin saw it, while first-wins
readers (some log pipelines) read the other value:

- boot line `"adapter":"drizzle","adapter":"prisma"` attested
  prisma; escaped `"adapt\u0065r"` beside `"adapter"`, or a
  duplicated inner `closures."auth.adapter":true` then `false`,
  hid a closure ON the same way;
- state file repeating `phase` (`cleanup` then
  `baseline-prisma`) or `cookie` (other token then the real
  one) passed the 44 F exact-key pin at read;
- evidence line `"result":"FAIL","result":"PASS"` filed as
  PASS under last-wins parse.

Every real emitter is `JSON.stringify` (`src/logger.ts`,
`writeStateFile`, `appendEvidenceFile`), which can never repeat
a key. The 56 F raw-text scanner now also runs in
`validateEnvDetailed` (boot line), `readStateFile`, and
`checkEvidencePath` (each prior line; `appendEvidenceFile`
inherits it). Key-like text inside a string value is not a key
and still passes.

Reproduced red first (duplicate-adapter boot line passed
baseline validation; harness unit 37 pass / 1 fail).

Runbook updated: 57 F pin in the expected-outcome paragraph +
one abort-matrix row (duplicate JSON keys in
boot line/state/evidence).

## Proof (exact numbers)

- Harness unit (`auth-staging-session-proof`): **38/38 PASS**
  (was 37; +1 packet-57 test: boot-line plain/escaped/inner-
  closures duplicates, state phase/cookie duplicates, evidence
  result duplicate refused; untouched boot/state and
  string-value positive controls pass).
- Unit set (staging-proof + scripts-retire-inventory + residue
  p38f + flags + prep): **66 pass, 0 fail** UTC and **66/0**
  Asia/Dhaka (was 65/65 in packet 56; retire 56 + residue 0 +
  7 closures OFF re-pinned green inside the set).
- Golden both TZ (embedded PG 17.4, `--test-concurrency=1`,
  `AUTH_DRIZZLE_GOLDEN=1`, per-file): session-preservation
  **47 checks**, auth-drizzle **309 checks**, Member-A prep
  **24 checks**, Member adjudication **19 checks** — UTC and
  Asia/Dhaka identical counts, all PASS, exit 0 each.
  (Harness-only change, golden surface untouched. Deps were
  installed into the copy for the run — npm workspace install
  hoisted to the copy root — and removed after; no
  `node_modules` in the delivered copy.)
- `tsc --noEmit` auth-service src exit 0; proof+changed test
  strict typecheck (`--ignoreConfig --strict --types node`)
  exit 0.

## Changed files (only these)

- `apps/auth-service/proof/staging-session-preservation.ts`
- `apps/auth-service/tests/auth-staging-session-proof.test.ts`
- `apps/auth-service/docs/STAGING-SESSION-PRESERVATION-RUNBOOK.md`
- `apps/auth-service/docs/DRIZZLE-P57F-AUTH-HARNESS.md` (this file)

## Remaining / Boss calls (unchanged from packet 56)

Packet 57 approval; operator runs the staging session sequence
per runbook (one closure at a time, adapter last); Member A
approval + staging catalog confirm; scripts-56 retire confirm +
DEC-26 timing; DEC-27 soak + backup before any production flip;
DEC-18/DEC-26 last.
