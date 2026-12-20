# Auth session-preservation harness — packet 46 batch F (2026-12-18)

Base packet 45 (`3c45411a`), copy `ecomate-drizzle-p46f`. All 7 auth
closures flag OFF, residue pin 0 (re-pinned green inside the unit
set: scripts-retire 56 + residue p38f + flags + prep), Member index
A still prep-only unapplied. **No push, no flag ON, no live DB/DDL,
staging/production untouched, no shared registry/env/compose/
portainer edit.** No new query path, no SQL change; harness is
operator-side prep only. OFF = exact Prisma, 0 new connection
(unchanged — proof harness only).

## Hardening in `proof/staging-session-preservation.ts`

Grounded in pinned BA 1.7.30 (`better-auth/dist/cookies/index.mjs`:
session_token maxAge=expiresIn 7d, session_data
maxAge=cookieCache.maxAge 300s, `__Secure-` prefix under
useSecureCookies; `better-call` serializer emits only
Max-Age/Path/HttpOnly/Secure/SameSite) + auth-options
(expiresIn 7d, cookieCache 300s, sameSite lax, host-only).

1. **Cookie lifetime pinned.** Max-Age was excluded from the
   fingerprint and never validated: a mint with `Max-Age=0`, a
   short Max-Age, or no Max-Age at all (dont-remember
   browser-session cookie) passed both phases while a real
   browser dropped it immediately/on close — the harness replay
   proved a session no browser would keep. session_token
   Max-Age must now be 604800s ±1h, session_data 300s ±60s.
2. **Exact names + exact attribute set; duplicates refused.**
   Any `*session_token` name passed, and conflicting duplicates
   (`Path=/api; Path=/`, `SameSite=None; SameSite=Lax`) passed
   the includes() checks while browsers apply last-wins and the
   sorted fingerprint is order-blind. Names must be exactly
   `( __Secure-)?better-auth.session_(token|data)` (state file
   too), attribute names exactly BA's emitted set
   (max-age/path/httponly/secure/samesite — Expires/Partitioned/
   anything else refused), no duplicate attribute names.
3. **dont_remember / chunked cookies refused, not dropped.** A
   live `dont_remember=true` or chunked `session_data.N` was
   silently ignored, so the replayed header was not the cookie
   set a browser holds. An emptied dont_remember (BA clearing a
   prior one) still passes.
4. **JSON content-type required.** Bare-null unresolved counted
   any body whose text was `null`, and a 200 HTML sign-in
   carrying a cookie went through mint validation. A proxy/WAF
   text/plain `null` could fake already-dead/revoked; now
   bare-null requires application/json, get-session 200
   non-JSON throws (state kept), and sign-in 200 non-JSON
   self-revokes like a non-200 (45 F path).
5. **Tamper control flips token part AND signature part.** The
   signed value is token.signature; flipping only the last char
   tests signature rejection before any DB lookup, so an adapter
   resolving unknown tokens passed. First-char flip must now
   also miss.
6. **Field types + prod-host widening.** Numeric token/userId/
   email in get-session crashed sha256/toLowerCase instead of
   failing closed; types pinned. Prod-shaped host regex now
   also refuses `prod<N>` and `prd` tokens (auth-prod2/auth-prd
   passed before).

Fixture honesty fix: the mock mint carried duplicated
`Path=/; HttpOnly` attrs and no Max-Age — not BA's real shape;
now `Max-Age=604800; Path=/; HttpOnly; Secure; SameSite=Lax`,
mock resolves/signs-out by token pair like a real server, and
45 F cases carry Max-Age so each still isolates its own defect.

Runbook updated: 46 F pins in the expected-outcome paragraph + one
abort-matrix row (Max-Age/dont_remember/chunked/duplicate-or-
unexpected attr/non-JSON).

## Proof (exact numbers)

- Harness unit (`auth-staging-session-proof`): **25/25 PASS** both
  TZ (was 22; +3 packet-46 tests).
- Unit set (staging-proof + scripts-retire-inventory + residue
  p38f + flags + prep): **53 pass, 0 fail** UTC and **53/0**
  Asia/Dhaka (was 50/50 in packet 45; retire 56 + residue 0 +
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
- `apps/auth-service/docs/DRIZZLE-P46F-AUTH-HARNESS.md` (this file)

## Remaining / Boss calls (unchanged from packet 45)

Packet 46 approval; operator runs the staging session sequence per
runbook (one closure at a time, adapter last); Member A approval +
staging catalog confirm; scripts-56 retire confirm + DEC-26 timing;
DEC-27 soak + backup before any production flip; DEC-18/DEC-26 last.
