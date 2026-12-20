# Auth session-preservation harness — packet 53 batch F (2026-12-18)

Base packet 52 → copy `ecomate-drizzle-p53f`.
All 7 auth closures flag OFF, residue pin 0 (re-pinned green inside
the unit set: scripts-retire 56 + residue p38f + flags + prep).
**No push, no flag ON, no live DB/DDL, staging/production
untouched, no shared registry/env/compose/portainer edit.**
Harness is operator-side prep only; OFF = exact Prisma behaviour
unchanged (no `src/` change at all).

## Edge found + hardening in `proof/staging-session-preservation.ts`

JSON shape exactness, completing the 43/46 F pin. Unresolved was
pinned to 200 + bare JSON `null` + a JSON content-type, but both
checks in `call()` were loose:

- media type: `/\bapplication\/json\b/i` also matches
  `application/json-patch+json` and `text/application/json`, so a
  proxy/WAF JSON-ish response passed the 46 F pin on every counted
  response — fake `/health`, fake already-dead get-session
  (cleanup deletes state, session still live), a mint accepted
  under a non-BA media type, fake sign-out success.
- bare-null: `text.trim() === 'null'` strips NBSP/other Unicode
  whitespace JSON itself forbids, so an NBSP-padded `null` no JSON
  parser accepts still counted as BA's session-less shape.
  (BOM is not a shape here: `res.text()` strips it before the
  harness sees the body.)

The real emitters never send either: BA/better-call and
`src/server.ts` send exactly `application/json`, and BA's
session-less body is exactly `null`.

Reproduced red first (NBSP-null shape passed cleanup as
already-dead, state deleted; 33 pass / 1 fail).

Fix: `call()` requires the exact media type `application/json`
(parameters like `charset=utf-8` allowed, case-insensitive) and
bare-null padded only by JSON whitespace (space/tab/CR/LF).
Positive controls pin charset + case-variant media type and
JSON-whitespace-padded `null` still passing.

Runbook updated: 53 F pin in the expected-outcome paragraph +
one abort-matrix row (non-JSON / bare-null JSON-ish shape).

## Proof (exact numbers)

- Harness unit (`auth-staging-session-proof`): **34/34 PASS**
  TZ=UTC (was 33; +1 packet-53 test: NBSP-null + json-patch +
  text/application/json get-session shapes, `/health` json-patch
  shape, sign-in mint self-revoke shape, sign-out shape,
  charset/case + JSON-whitespace positive controls).
- Unit set (staging-proof + scripts-retire-inventory + residue
  p38f + flags + prep): **62 pass, 0 fail** UTC and **62/0**
  Asia/Dhaka (was 61/61 in packet 52; retire 56 + residue 0 +
  7 closures OFF re-pinned green inside the set).
- Golden both TZ (embedded PG 17.4, `--test-concurrency=1`,
  `AUTH_DRIZZLE_GOLDEN=1`, per-file): session-preservation
  **47 checks**, auth-drizzle **309 checks**, Member-A prep
  **24 checks**, Member adjudication **19 checks** — UTC and
  Asia/Dhaka identical counts, all PASS, exit 0 each (first UTC
  auth-drizzle attempt failed under parallel packet load with
  its error filtered out of the log; re-run alone PASS 309).
  (Harness-only change, golden surface untouched. Deps were
  symlinked from the packet-51f copy for the run and removed
  after; no `node_modules` in the delivered copy.)
- `tsc --noEmit` auth-service src exit 0; proof+changed test
  strict typecheck (`--ignoreConfig --strict --types node`)
  exit 0.

## Changed files (only these)

- `apps/auth-service/proof/staging-session-preservation.ts`
- `apps/auth-service/tests/auth-staging-session-proof.test.ts`
- `apps/auth-service/docs/STAGING-SESSION-PRESERVATION-RUNBOOK.md`
- `apps/auth-service/docs/DRIZZLE-P53F-AUTH-HARNESS.md` (this file)

## Remaining / Boss calls (unchanged from packet 52)

Packet 53 approval; operator runs the staging session sequence
per runbook (one closure at a time, adapter last); Member A
approval + staging catalog confirm; scripts-56 retire confirm +
DEC-26 timing; DEC-27 soak + backup before any production flip;
DEC-18/DEC-26 last.
