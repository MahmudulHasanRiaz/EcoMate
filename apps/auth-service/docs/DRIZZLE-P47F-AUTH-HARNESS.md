# Auth session-preservation harness — packet 47 batch F (2026-12-18)

Base packet 46 (`fd2617e1`), copy `ecomate-drizzle-p47f`. All 7 auth
closures flag OFF, residue pin 0 (re-pinned green inside the unit
set: scripts-retire 56 + residue p38f + flags + prep), Member index
A still prep-only unapplied. **No push, no flag ON, no live DB/DDL,
staging/production untouched, no shared registry/env/compose/
portainer edit.** No new query path, no SQL change; harness is
operator-side prep only. OFF = exact Prisma, 0 new connection
(unchanged — proof harness only).

## Hardening in `proof/staging-session-preservation.ts`

Grounded in pinned BA 1.7.30 (`better-auth/dist/cookies/index.mjs`:
`useSecureCookies` ⇒ `__Secure-` name prefix; `expireCookie` =
empty value + Max-Age=0, `deleteSessionCookie` only with
bare-null/401; `better-call` signed value =
`encodeURIComponent(token.signature)`, compact session_data =
base64url; sign-out = 200 JSON `{success:true}`) + auth-options
(`useSecureCookies: true`, expiresIn 7d, cookieCache 300s).

1. **Empty/clearing duplicate session cookies refused.** An empty
   `session_token`/`session_data` was skipped before the duplicate
   check, so live-then-clearing passed and the harness replayed a
   cookie a real browser had just deleted.
2. **`__Secure-` prefix pinned.** An unprefixed https mint (or
   token/data prefix disagreement, state file too) passed both
   phases although the configured BA cookie is always prefixed.
3. **Cookie value charset pinned** to BA's shape
   (`[A-Za-z0-9._%-]+`): space/quoted/comma values parse
   differently in a browser jar than in the replay header.
4. **Counted responses completed.** Text `/health` embedding the
   ok JSON, a get-session that resolves in the body while clearing
   the cookie (session_data refresh still allowed), and a
   non-JSON / `success!=true` sign-out now fail closed, state kept.
5. **State shape pinned at read.** `cookieAttrs` must be the exact
   configured attr set (loose shapes used to fail the flip
   comparison only AFTER verify-drizzle revoked the baseline);
   `cleanup` phase, boot-after-mint, and non-7d mint window refuse.
6. **Evidence/paths pre-checked.** Existing evidence must be
   newline-terminated JSONL (appending otherwise corrupts the
   packet after the phase advanced); state/evidence directory
   paths refuse clearly. `prd<N>` hosts refused; UTC offsets
   bounded to real -12:00..+14:00.

Fixture honesty fix: the mock mint now uses the real
`__Secure-better-auth.session_token` name (47 F prefix pin), and
the 45 F session_data-Secure case carries prefixed names so it
still isolates its own defect.

Runbook updated: 47 F pins in the expected-outcome paragraph + one
abort-matrix row (clearing/value-shape/prefix/get-session-clearing/
sign-out-success/evidence-JSONL).

## Proof (exact numbers)

- Harness unit (`auth-staging-session-proof`): **28/28 PASS** both
  TZ (was 25; +3 packet-47 tests).
- Unit set (staging-proof + scripts-retire-inventory + residue
  p38f + flags + prep): **56 pass, 0 fail** UTC and **56/0**
  Asia/Dhaka (was 53/53 in packet 46; retire 56 + residue 0 +
  7 closures OFF re-pinned green inside the set).
- Golden both TZ (embedded PG 17.4, `--test-concurrency=1`,
  `AUTH_DRIZZLE_GOLDEN=1`, per-file): session-preservation
  **47 checks**, auth-drizzle **309 checks**, Member-A prep
  **24 checks**, Member adjudication **19 checks** — UTC and
  Asia/Dhaka identical counts, all PASS.
- `tsc --noEmit` auth-service src exit 0; proof+changed test
  strict typecheck (`--ignoreConfig --strict --types node`)
  exit 0.

## Changed files (only these)

- `apps/auth-service/proof/staging-session-preservation.ts`
- `apps/auth-service/tests/auth-staging-session-proof.test.ts`
- `apps/auth-service/docs/STAGING-SESSION-PRESERVATION-RUNBOOK.md`
- `apps/auth-service/docs/DRIZZLE-P47F-AUTH-HARNESS.md` (this file)

## Remaining / Boss calls (unchanged from packet 46)

Packet 47 approval; operator runs the staging session sequence per
runbook (one closure at a time, adapter last); Member A approval +
staging catalog confirm; scripts-56 retire confirm + DEC-26 timing;
DEC-27 soak + backup before any production flip; DEC-18/DEC-26 last.
