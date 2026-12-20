# Auth session-preservation harness / Member index prep — packet 45 batch F (2026-12-18)

Base packet 44 (`bf4ccfa5`), copy `ecomate-drizzle-p45f`. All 7 auth
closures flag OFF, residue pin 0 (re-pinned green inside the unit set:
scripts-retire 56 + residue p38f + flags + prep), Member index A still
prep-only unapplied (golden below re-proves pins; no live migration,
no DDL). **No push, no flag ON, no live DB/DDL, staging/production
untouched.** No new query path, no SQL change; harness is
operator-side prep only.

## Hardening in `proof/staging-session-preservation.ts`

1. **Non-200 sign-in orphaned a mint.** 44 F self-revocation only ran
   after a 200; a 500/302 sign-in response still carrying a
   `session_token` cookie (error after session creation, proxy
   status rewrite) left a live untracked session. Now any non-200
   carrying a session cookie is self-revoked before the error
   propagates (WARNING note if unprovable). `revokeMinted` also now
   attempts the sign-out even when its get-session pre-check throws
   (e.g. mixed identity), so the mint is killed server-side even
   when revocation cannot be proven.
2. **Mint expiry pinned both sides.** 44 F bounded expiry above
   (7d + 1h); a fresh mint expiring well short of 7d (different
   session policy, or a slid/adopted old session) passed and would
   die mid-sequence. Expiry must now land in 7d ± 1h.
3. **Sign-in body token vs cookie session.** The body `token` was
   ignored; a response mixing two sessions would pin the
   cookie-resolved one silently. Body token (when present) must
   equal the resolved session token, else refused + self-revoked.
4. **Cookie attrs pinned to config at mint.** The flip comparison
   only proved attrs did not CHANGE; a baseline mint already
   carrying `Path=/api`, `SameSite=None`, a `Domain=` scope, or a
   `session_data` cookie missing Secure (only the token cookie was
   checked) passed both phases while a real browser never sends
   that cookie the way the harness replays it. Every kept cookie
   must now carry HttpOnly + Secure (https) + `Path=/` +
   `SameSite=Lax` + no `Domain=` (auth-options:
   useSecureCookies/sameSite lax/httpOnly/secure,
   crossSubDomainCookies OFF = host-only).
5. **Boot line exact key set; mixed identity fails closed.** The
   logger emits exactly 6 keys (`ts/level/service/msg/adapter/
   closures`); a pasted line with smuggled extra fields is refused.
   A get-session response whose `user.id` != `session.userId` no
   longer silently prefers `user.id` (could pin the wrong identity
   into state or pass cleanup's identity check).

Runbook updated: 45 F pins in the expected-outcome paragraph + one
abort-matrix row (cookie attrs / short-of-7d / body-token / mixed
identity).

## Proof (exact numbers)

- Harness unit (`auth-staging-session-proof`): **22/22 PASS** both TZ
  (was 19; +3 packet-45 tests).
- Unit set (staging-proof + scripts-retire-inventory + residue
  p38f + flags + prep): **50 pass, 0 fail** UTC and **50/0**
  Asia/Dhaka (was 47/47 in packet 44; retire 56 + residue 0 +
  7 closures OFF re-pinned green inside the set).
- Golden both TZ (embedded PG 17.4, `--test-concurrency=1`,
  `AUTH_DRIZZLE_GOLDEN=1`, per-file): session-preservation
  **47 checks**, auth-drizzle **309 checks**, Member-A prep
  **24 checks**, Member adjudication **19 checks** — UTC and
  Asia/Dhaka identical counts, all PASS. Note: several legs first
  failed embedded-PG boot with `/tmp` (shared 512M) at 97-99% under
  parallel-batch pressure (`No space left on device` in initdb);
  every leg then passed alone once `/tmp` drained, no assertion
  failure observed.
- `tsc --noEmit` auth-service src exit 0; proof+changed test strict
  typecheck (`--ignoreConfig --strict --types node`) exit 0.

## Changed files (only these)

- `apps/auth-service/proof/staging-session-preservation.ts`
- `apps/auth-service/tests/auth-staging-session-proof.test.ts`
- `apps/auth-service/docs/STAGING-SESSION-PRESERVATION-RUNBOOK.md`
- `apps/auth-service/docs/DRIZZLE-P45F-AUTH-HARNESS.md` (this file)

## Remaining / Boss calls (unchanged from packet 44)

Packet 45 approval; operator runs the staging session sequence per
runbook (one closure at a time, adapter last); Member A approval +
staging catalog confirm; scripts-56 retire confirm + DEC-26 timing;
DEC-27 soak + backup before any production flip; DEC-18/DEC-26 last.
