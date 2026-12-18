# Auth session-preservation harness — packet 58 batch F (2026-12-18)

Base 09b61b91 (packet 57) → copy `ecomate-drizzle-p58f`.
All 7 auth closures flag OFF, residue pin 0 (re-pinned green inside
the unit set: scripts-retire 56 + residue p38f + flags + prep).
**No push, no flag ON, no live DB/DDL, staging/production
untouched, no shared registry/env/compose/portainer edit.**
Harness is operator-side prep only; OFF = exact Prisma behaviour
unchanged (no `src/` change at all).

## Edge found + hardening in `proof/staging-session-preservation.ts`

Non-canonical JSON string escapes, the next exactness gap after
56/57 F duplicate keys. A NON-duplicate escaped spelling still
passed every pin, while raw-text readers (log grep, WAF/proxy
rules, an operator eyeballing the line) see a different string
than the proof attests:

- boot line `"adapter":"pris\u006da"` attested prisma, escaped
  `"auth.\u0061dapter"` closure key likewise;
- counted bodies: `/health` `"status":"o\u006b"`, sign-in
  `"token":"token-\u0031"` (or `\/` in a user field) minted,
  get-session escaped `session.token` resolved, sign-out
  `"succ\u0065ss":true` counted as BA sign-out proof;
- state file `"phase":"baseline-\u0070risma"` passed at read;
  evidence `"result":"P\u0041SS"` filed as PASS.

Every real emitter is `JSON.stringify` (BA/better-call,
`src/server.ts` sendJson, `src/logger.ts`, `writeStateFile`,
`appendEvidenceFile`), whose escape set is exact: `\"` `\\`
`\b` `\f` `\n` `\r` `\t`, `\u00XX` (lowercase hex) for the
other control chars, and `\udXXX` only for a LONE surrogate.
It never emits `\/`, `\uXXXX` of a printable/non-ASCII char,
uppercase hex, or an escaped surrogate pair (the raw char is
emitted). The 56 F raw-text scanner is now `scanJsonText`
(duplicate keys + non-canonical escapes in one pass;
`jsonTextIssue` phrases the refusal, duplicate winning when
both are present, e.g. an escaped duplicate key) and runs at
every 56/57 F site: counted bodies (health/get-session/
sign-out refuse with state kept, sign-in mint self-revokes),
boot line, state file, prior evidence lines. Canonical
escapes in a string value (user name with quote/backslash/
newline/tab/`\u0001`/lone surrogate) and raw non-ASCII still
pass end to end.

Reproduced red first (escaped-adapter boot line passed
baseline validation; harness unit 38 pass / 1 fail).

Runbook updated: 58 F pin in the expected-outcome paragraph +
one abort-matrix row (non-canonical JSON string escapes).

## Proof (exact numbers)

- Harness unit (`auth-staging-session-proof`): **39/39 PASS**
  both TZ (was 38; +1 packet-58 test: boot-line escaped
  adapter/closures-key, health escaped status, sign-in escaped
  token + `\/` mint self-revoked, get-session escaped token /
  sign-out escaped key state kept, state escaped phase,
  evidence escaped result refused; canonical-escape + raw
  non-ASCII positive control passes baseline + cleanup).
- Unit set (staging-proof + scripts-retire-inventory + residue
  p38f + flags + prep): **67 pass, 0 fail** UTC and **67/0**
  Asia/Dhaka (was 66/66 in packet 57; retire 56 + residue 0 +
  7 closures OFF re-pinned green inside the set).
- Golden both TZ (embedded PG 17.4, `--test-concurrency=1`,
  `AUTH_DRIZZLE_GOLDEN=1`, per-file, `TMPDIR=/dev/shm` — /tmp
  was full from parallel batches): session-preservation
  **47 checks**, auth-drizzle **309 checks**, Member-A prep
  **24 checks**, Member adjudication **19 checks** — UTC and
  Asia/Dhaka identical counts, all PASS, exit 0 each.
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
- `apps/auth-service/docs/DRIZZLE-P58F-AUTH-HARNESS.md` (this file)

## Remaining / Boss calls (unchanged from packet 57)

Packet 58 approval; operator runs the staging session sequence
per runbook (one closure at a time, adapter last); Member A
approval + staging catalog confirm; scripts-56 retire confirm +
DEC-26 timing; DEC-27 soak + backup before any production flip;
DEC-18/DEC-26 last.
