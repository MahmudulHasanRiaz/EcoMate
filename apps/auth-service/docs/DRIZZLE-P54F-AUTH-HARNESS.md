# Auth session-preservation harness — packet 54 batch F (2026-12-18)

Base packet 53 → copy `ecomate-drizzle-p54f`.
All 7 auth closures flag OFF, residue pin 0 (re-pinned green inside
the unit set: scripts-retire 56 + residue p38f + flags + prep).
**No push, no flag ON, no live DB/DDL, staging/production
untouched, no shared registry/env/compose/portainer edit.**
Harness is operator-side prep only; OFF = exact Prisma behaviour
unchanged (no `src/` change at all).

## Edge found + hardening in `proof/staging-session-preservation.ts`

Sign-in body exactness, completing the 45/46/53 F mint pin. The
mint's media type was exact (53 F) and the body token was pinned
when present (45 F), but the body itself was never required to be
BA's session JSON. A 200 `application/json` sign-in carrying a
live mint cookie passed baseline (state written) with:

- an unparseable (`not-json`), `null`, `{}` or
  `{"success":true}` token-less body — cookie + get-session
  alone carried the proof, unlike every other counted response
  (health/get-session/sign-out all require their exact parsed
  shape);
- a body naming a different user (`user.id`/email) than the
  cookie-resolved session — the 45 F mixed-identity class on
  the body side;
- `redirect:true` + `url` (the harness sends no callbackURL, so
  BA 1.7.30 sign-in/email returns `redirect:false` and drops
  `url`), or the two-factor intercept shape
  (`twoFactorRedirect:true`) beside a live cookie — real 2FA
  deletes the session before answering, so that pairing is a
  mixed/proxy response, not a mint.

BA 1.7.30 sign-in/email success is exactly
`{redirect:false, token, user:{id,email,...}}` (verified in the
installed dist + `auth-flows` body-token assertion).

Reproduced red first (garbage-body mint passed baseline, state
written; 34 pass / 1 fail).

Fix: `validateMint` requires the parsed body object with
`redirect === false`, no `twoFactorRedirect`, a string `token`
equal to the resolved session token (required now, not
optional-when-present), and `user.id`/email matching the
resolved session/proof email (extra `parseUserOutput` user
fields allowed). Failures self-revoke via the existing 44 F
path. Test mock aligned to the real BA body shape.

Runbook updated: 54 F pin in the expected-outcome paragraph +
one abort-matrix row (sign-in body shape).

## Proof (exact numbers)

- Harness unit (`auth-staging-session-proof`): **35/35 PASS**
  (was 34; +1 packet-54 test: garbage/null/`{}`/success-only/
  mixed-user/redirect/2FA mint bodies self-revoking with no
  state, exact-BA-shape positive control).
- Unit set (staging-proof + scripts-retire-inventory + residue
  p38f + flags + prep): **63 pass, 0 fail** UTC and **63/0**
  Asia/Dhaka (was 62/62 in packet 53; retire 56 + residue 0 +
  7 closures OFF re-pinned green inside the set).
- Golden both TZ (embedded PG 17.4, `--test-concurrency=1`,
  `AUTH_DRIZZLE_GOLDEN=1`, per-file): session-preservation
  **47 checks**, auth-drizzle **309 checks**, Member-A prep
  **24 checks**, Member adjudication **19 checks** — UTC and
  Asia/Dhaka identical counts, all PASS, exit 0 each.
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
- `apps/auth-service/docs/DRIZZLE-P54F-AUTH-HARNESS.md` (this file)

## Remaining / Boss calls (unchanged from packet 53)

Packet 54 approval; operator runs the staging session sequence
per runbook (one closure at a time, adapter last); Member A
approval + staging catalog confirm; scripts-56 retire confirm +
DEC-26 timing; DEC-27 soak + backup before any production flip;
DEC-18/DEC-26 last.
