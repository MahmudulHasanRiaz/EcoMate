# Staging session-preservation / rollback proof — operator runbook

Packet 40 batch F executable prep. Harness:
`proof/staging-session-preservation.ts` (37 F, hardened 39 E + 40 F + 42 F + 43 F + 44 F + 45 F + 46 F + 47 F + 48 F + 49 F + 50 F + 51 F + 52 F + 53 F + 54 F + 55 F + 56 F + 57 F + 58 F + 59 F + 60 F + 61 F + 62 F + 63 F + 64 F + 65 F + 66 F).
**This runbook flips nothing itself.** The operator flips staging env +
restarts auth BETWEEN phases; the harness only attests + asserts.
Production is never a target (prod-shaped host refused even if
allowlisted). No live DDL. Member index A and scripts-56 retire are
separate gates (`docs/prep/member-index-a/README.md`,
`docs/SCRIPTS-56-RETIRE-INVENTORY.md`) — do not combine with this proof.

## What it proves (and does not)

Proves: a Prisma-minted session cookie resolves the **same token, user,
and exact expiry** after `auth.adapter` flips to Drizzle + restart, and a
Drizzle-minted cookie survives rollback to Prisma — every read forced to
the DB (`disableCookieCache=true`, so the 300s compact cookie cache
cannot fake preservation), tampered cookie rejected in both verify
phases, cookie security attributes unchanged across the flip, the
Prisma-minted baseline session is signed out and revocation-proven
under Drizzle once preservation passes (44 F — it is not left live
and untracked when state moves to the fresh mint), cleanup
sign-out actually revokes. The sequence leaves zero live proof
sessions: a mint that fails validation or state-write self-revokes
before the error propagates. Adapter identity is **attested** from the
full fresh boot log line (ts/level/service/msg, exactly 7 closures, all
non-adapter closures OFF, boot ts strictly increasing = real restart);
`/health` does not expose the adapter, so it is never claimed as
directly observed. One closure at a time, **adapter last**: the other
six closures (social/impersonation/lockout/direct-reads/internal-writes/
org-limits) each need their own staging flow proof before this one;
this harness covers session preservation for `auth.adapter` only.

## Preconditions

- [ ] Packet approval for the staging flip; DEC-27 soak + backup gates
      still govern any production flip afterwards.
- [ ] Dedicated staging proof account (email+password) that may be
      signed in/out repeatedly; never a real tenant/operator account.
- [ ] Staging auth host known exactly; env companions already present
      in compose/Portainer/`.env.example` (verified 40 F: master,
      pool max, closures list, and all 7 per-closure keys, empty=OFF).
- [ ] Private state dir (**0700 exactly** — 42 F: harness refuses any
      group/world access on the state/evidence parent, on read as
      well as write; `chmod 700` the dir, state+evidence files 0600)
      on the operator machine. State file holds the live cookie at
      0600; never commit/share it. State/evidence paths are
      pre-checked before any sign-in, so a bad path cannot orphan a
      minted session. **No leftover state file**: baseline refuses to
      overwrite an existing one — finish/cleanup the old sequence
      first, never delete state manually while its session may live.
- [ ] Whole sequence inside the 1d `updateAge` window (exact-expiry
      assertion fails closed after a slide; re-run from baseline).
- [ ] Rollback env prepared before starting: flag empty + restart.

## Commands (operator shell, `apps/auth-service/`)

```bash
export AUTH_STAGING_PROOF_CONFIRM=staging-session-preservation
export AUTH_STAGING_BASE_URL=https://<staging-auth-host>
export AUTH_STAGING_ALLOWED_HOST=<staging-auth-host>
export AUTH_STAGING_PROOF_STATE=$HOME/.p40f-auth-proof/state.json   # 0700 dir
export AUTH_STAGING_PROOF_EVIDENCE=$HOME/.p40f-auth-proof/evidence.jsonl
export AUTH_STAGING_PROOF_EMAIL=<dedicated staging proof account>
export AUTH_STAGING_PROOF_PASSWORD='<from operator secret store>'
# Each phase: paste the CURRENT process boot line verbatim:
# {"ts":...,"level":"info","service":"auth-service",
#  "msg":"auth.database.adapter","adapter":"prisma|drizzle",
#  "closures":{all 7; auth.adapter per phase, every other false}}
export AUTH_STAGING_ADAPTER_LOG_LINE='<full logger line>'
```

1. Baseline (flags OFF, adapter=prisma attested):
   ```bash
   AUTH_STAGING_EXPECT_ADAPTER=prisma \
     node --import tsx proof/staging-session-preservation.ts preflight
   node --import tsx proof/staging-session-preservation.ts baseline-prisma
   ```
   `preflight` = env + boot line + `/health` only (no sign-in, state
   untouched) — run it after every restart before the real phase.
2. Operator: set staging `AUTH_DRIZZLE_DATABASE_ENABLED=true` +
   `AUTH_DRIZZLE_CLOSURE_AUTH_ADAPTER=true` (all other closure keys
   empty), restart **auth only**, capture the new boot line
   (adapter=drizzle, boot ts later than baseline).
   ```bash
   AUTH_STAGING_EXPECT_ADAPTER=drizzle \
     node --import tsx proof/staging-session-preservation.ts preflight
   node --import tsx proof/staging-session-preservation.ts verify-drizzle
   ```
3. Operator: flag empty/OFF, restart auth only, capture boot line
   (adapter=prisma, boot ts later again).
   ```bash
   AUTH_STAGING_EXPECT_ADAPTER=prisma \
     node --import tsx proof/staging-session-preservation.ts preflight
   node --import tsx proof/staging-session-preservation.ts verify-rollback
   node --import tsx proof/staging-session-preservation.ts cleanup
   ```

Expected: 7 PASS lines (3 preflight + baseline + verify-drizzle +
verify-rollback + cleanup) and 7 redacted evidence JSONL records
(hashes/boot ts/attested adapter only — no cookie, password, or email).
Cleanup deletes the state file after proving revocation (or labels an
already-dead session). 42 F: cleanup first pins that the resolving
session is the recorded token/user — a swapped/corrupted state is
refused without sign-out, state kept. 43 F: "unresolved" means
exactly BA's session-less shape (200 + bare JSON `null`) — a 401, a
200 HTML maintenance page, or a 200 `{}` fails the phase with state
kept, never counts as tamper-rejection / already-dead / revoked; an
already-expired sign-in mint is refused before any state is written
(44 F: so is a mint expiring beyond the 7d session-config window,
and either mint is self-revoked; 45 F: expiry is pinned both sides
of the 7d window, a non-200 sign-in carrying a session cookie is
self-revoked too, every kept cookie must carry the configured
HttpOnly/Secure/Path=/ /SameSite=Lax/host-only attrs, and the boot
line must be exactly the 6 logger-written keys; 46 F: cookie
lifetime is pinned too — session_token Max-Age must be the
configured 604800s and session_data 300s, exact BA cookie names and
attribute set only, duplicate/conflicting attrs, a live
dont_remember, or chunked session_data all refuse the mint, and
every counted response must be JSON content-type so a proxy text
`null`/HTML page cannot fake unresolved or a mint; the tamper
control flips the token part and the signature part separately;
47 F: an empty/clearing duplicate session cookie, a non-BA cookie
value shape, or an unprefixed/mixed-prefix mint on https refuses
the mint — `useSecureCookies=true` always mints `__Secure-` names;
a get-session that resolves while clearing the cookie, a text
`/health`, and a non-JSON/non-`success:true` sign-out fail closed
with state kept; state `cookieAttrs`/phase/boot/mint-window shape
is pinned at read so a corrupted state fails before verify-drizzle
revokes the baseline; the evidence file must already be
newline-terminated JSONL; 48 F: counted responses must not diverge
the browser jar from the replayed cookie — get-session may re-set
only the same session_token pair / a fresh 300s session_data, and
bare-null or sign-out setting a live session cookie fails closed
with state kept; 49 F: a session cookie in non-canonical name
form — whitespace before `=` (`session_token =…`, stored by a
browser under the trimmed name) or a bare name with no `=`
(treated by a browser as an empty-value clearing cookie) —
refuses the mint/counted response instead of being silently
dropped while the browser jar rotates/clears; BA only ever emits
canonical `name=value` (`name=; Max-Age=0` to clear), and a
whitespace-name mint self-revokes like a canonical one; 50 F: a
folded/comma-joined Set-Cookie line carrying a session segment
after the comma — `foo=bar; Path=/, session_token=…` — refuses
the mint/counted response instead of being classified by the
first cookie only, and a folded mint self-revokes; BA emits one
Set-Cookie header per cookie, never a folded line; 51 F: any
session cookie on `/health` — which sets none and runs first in
every phase — refuses proof instead of being silently dropped
while the replayed cookie passes; 52 F: a `Clear-Site-Data`
header naming `"cookies"`/`"*"` on `/health`, get-session or
sign-in refuses proof — it wipes the browser jar with no
Set-Cookie at all while the harness replay passes, and a mint
beside it self-revokes; cache/storage-only values are ignored
and sign-out clearing is allowed, revocation still proven by
the bare-null read; 53 F: the JSON pin is exact — media type
must be exactly `application/json` (charset parameter allowed;
`application/json-patch+json` / `text/application/json` refuse
proof) and bare-null may be padded only by JSON whitespace,
not NBSP); 54 F: a mint must carry BA's exact sign-in body
`{redirect:false, token, user:{id,email}}` matching the resolved
session — garbage/null/token-less/mixed-user/`redirect:true`/
two-factor-intercept bodies beside a live cookie self-revoke
instead of passing on cookie + get-session alone; 55 F: every
counted body must carry exactly its real top-level key set —
`/health` `{status,db}`, sign-in `{redirect,token,user}`,
get-session `{session,user}`, sign-out `{success}` — smuggled
extras beside the checked fields (a `/health` adapter field, a
sign-out provider-logout `url`/`redirect`, a get-session
`needsRefresh` or missing `user` object) refuse proof, mint
self-revoking; 56 F: a
counted body repeating a JSON key at any depth — escaped
spelling included (`"tok\u0065n"` beside `"token"`) — refuses
proof, mint self-revoking: `JSON.parse` is last-wins so the
duplicate collapsed to the exact 55 F set, while first-wins
readers see the other value, and the real `JSON.stringify`
emitters never repeat a key; key-like text inside a string
value is not a duplicate; 57 F: the same duplicate-key refusal
covers the operator-side JSON — boot-log attestation line
(adapter/closures named twice, escaped spelling included),
state file (repeated `phase`/`cookie`), and prior evidence
JSONL lines (repeated `result`) — all `JSON.stringify`-written,
so a repeat is hand-edited/corrupted, never the real artifact;
58 F: non-canonical JSON string escapes refuse proof on both
sides too — an escaped spelling (`"pris\u006da"` adapter,
`"o\u006b"` health status, `"token-\u0031"` mint token,
escaped state `phase` / evidence `result`, `\/` in a user
field) attests a string raw-text readers never see, and
`JSON.stringify` never emits `\/`, `\uXXXX` of a printable
char, uppercase hex, or an escaped surrogate pair; its exact
canonical escapes (quote/backslash/control/lone-surrogate)
and raw non-ASCII still pass; 59 F: every prior evidence line
must be exactly the harness evidence record — 8 keys, canonical
ts, `PASS` only, phase/adapter/boot/token/expiry cross-fields as
written — so a hand-filed `{"result":"PASS"}`, a `FAIL` line, a
scalar, or a record smuggling extra fields refuses the phase
pre-mint instead of riding in the packet as harness proof, and
the harness never appends a record its own check would refuse;
60 F: the inner session/user objects carry only the BA output
row shape (core + `platformRole` + registered plugin fields,
subsets allowed) — a smuggled `session.adapter` /
`user.isAdmin` / `user.password` beside the exact top level
refuses proof, mint self-revoking; 61 F: the inner values
carry the BA column types too (String/Boolean/DateTime-as-ISO
instant, null only where nullable) — `emailVerified:"true"`,
`banned:"false"`, `platformRole:["superadmin"]` or
`createdAt:123` beside the exact keys refuses proof the same
way; 62 F: date fields carry the canonical `toISOString()`
spelling only (`...T...sssZ`, the only form Prisma Date /
Drizzle timestamp(3) date-mode emit) — an offset (`+06:00`),
no-millis or µs-fraction spelling of the same instant refuses
proof the same way; 63 F: the date instants order coherently
(session `createdAt` ≤ `updatedAt` ≤ `expiresAt`, user
`createdAt` ≤ `updatedAt`, present fields only) — an
impossible order (updated before created, created after
expiry; proxy/wrong app, or a swapped created/updated column
mapping on the flip) refuses proof the same way; 64 F: the
pair orders coherently across objects too (user `createdAt`
≤ session `createdAt`/`updatedAt`/`expiresAt`, present
fields only) — a session predating its own user (proxy/
wrong app, or a join/column mapping mixing user and
session rows on the flip) refuses proof the same way;
65 F: the session lifetime span fits the policy too
(`expiresAt` at most the 7d `expiresIn` after the
session's own `updatedAt`, present fields only;
`createdAt` unpinned — a refreshed session expires more
than 7d after creation) — an over-long span (proxy/
wrong app, or a TZ-shifted `updatedAt` / mixed-row
`expiresAt` mapping on the flip) refuses proof the same
way; 66 F: identity strings are exact too (present
session/user `id`, session `userId`/
`activeOrganizationId`/`impersonatedBy` non-empty and
unpadded, subsets allowed) — an empty/padded identity
(`session.id:""`, `activeOrganizationId:""`,
`impersonatedBy:"admin-1 "`, a padded `user.id`/
`session.userId` beside a subset missing the other; proxy/wrong app, or a column
mapping defaulting a missing join value to `""` instead
of null on the flip) refuses proof the same way.
State and evidence paths must be
different files. If an evidence-append failure
ever prints `do NOT re-run this phase`, the phase work already
succeeded and state advanced: fix the evidence path and file the
PASS line manually; re-running is out-of-order by design.

## Abort / rollback matrix

| Failure | Meaning | Action |
|---|---|---|
| preflight FAIL | env/boot line/health wrong; nothing minted | fix env or restart; do not proceed |
| baseline FAIL | Prisma path itself unhealthy | stop; flags stay OFF; investigate staging |
| verify-drizzle FAIL (token/expiry/attrs/tampered) | preservation broken or >1d slide | flag OFF + restart immediately, keep state+evidence+boot lines, do not proceed to next closure; re-run from baseline only after root cause |
| verify-rollback FAIL | Drizzle-minted session lost on rollback | stay OFF (already rolled back), keep evidence, escalate before any re-flip |
| cleanup FAIL (revocation) | session still resolves after sign-out | state kept for retry; revoke via internal ops; do not delete state manually until session is dead |
| baseline FAIL (state exists) | leftover state from an earlier sequence | finish that sequence or run cleanup against it; never overwrite/delete manually |
| cleanup FAIL (identity) | resolving session != recorded token/user; state corrupted/swapped | state kept, nothing signed out; investigate before any re-run |
| any FAIL (only 200 bare-null counts as unresolved) | 401/HTML/`{}` from get-session: proxy, WAF, maintenance page or wrong host — dead/revoked NOT proven | state kept; fix routing/host, re-run the same phase; never delete state on this |
| baseline/verify FAIL (already-expired session) | sign-in minted a session already past expiry: clock/config broken | no state written for that mint; fix staging clock/session config, re-run from baseline |
| verify-drizzle FAIL (baseline sign-out/revocation) | preservation passed but the Prisma-minted session could not be revoked under Drizzle | state kept, nothing fresh minted; fix sign-out path, re-run verify-drizzle as-is |
| verify-drizzle FAIL after `baseline session already revoked` | fresh mint/check/write failed after baseline revocation (fresh mint self-revoked) | run cleanup to clear the dead-baseline state, roll back, root-cause, re-run from baseline |
| any FAIL (`WARNING minted session could NOT be proven revoked`) | a failed mint may still be live and untracked | revoke the proof account's sessions via internal ops before re-running anything |
| baseline/verify FAIL (cookie attrs / short-of-7d / body-token / mixed identity) | mint does not match the configured session policy, or the response mixed two sessions | mint self-revoked (sign-out attempted even when unprovable); fix staging cookie/session config, re-run from baseline |
| baseline/verify FAIL (Max-Age / dont_remember / chunked / duplicate or unexpected cookie attr / non-JSON) | cookie lifetime or shape is not the configured BA cookie (browser would drop or mis-send it), or a proxy answered instead of BA | mint self-revoked; fix staging cookie/session config or routing, re-run from baseline |
| any FAIL (clearing cookie / value shape / __Secure- prefix / get-session clearing / sign-out success / evidence JSONL) | mint or counted response is not the configured BA shape, or the evidence file is not harness JSONL | mint self-revoked / state kept as the message says; fix staging cookie/session config, routing, or start a fresh evidence file, re-run the same phase |
| any FAIL (different session_token / live session cookie on bare-null or sign-out / duplicate session cookies on a counted response) | get-session/sign-out set a session cookie the proof never tracked (rotation, proxy, or wrong app): browser jar diverged from the replay, dead/revoked NOT proven | state kept; investigate staging cookie/session config and routing, re-run the same phase; if a live untracked session may exist, revoke the proof account's sessions via internal ops first |
| any FAIL (non-canonical session cookie) | whitespace/bare session-cookie name a browser still honours (proxy/header rewriting or wrong app): jar would rotate/clear while the replay passes | mint self-revoked / state kept as the message says; investigate staging cookie/header handling and routing, re-run the same phase |
| any FAIL (folded/comma-joined session cookie) | session segment folded after a comma into one Set-Cookie line (proxy/header folding or wrong app): agents that split folded headers store a session the replay never tracked | mint self-revoked / state kept as the message says; investigate staging cookie/header handling and routing, re-run the same phase |
| any FAIL (`/health` set a session cookie) | live/clearing/chunked/dont_remember/whitespace/folded session cookie on `/health` (proxy or wrong service; the real `/health` sets none): jar would rotate/clear before the counted responses even run | state kept, nothing minted/signed out behind it; investigate staging routing, re-run the same phase; if a live untracked session may exist, revoke the proof account's sessions via internal ops first |
| any FAIL (Clear-Site-Data cookies header) | `/health`/get-session/sign-in sent `Clear-Site-Data: "cookies"`/`"*"` (proxy or wrong service; the real auth service never sends it): a browser wipes the session jar while the replay passes | mint self-revoked / state kept as the message says; investigate staging routing, re-run the same phase |
| any FAIL (non-JSON content-type / only 200 bare-null counts as unresolved, JSON-ish shape) | counted response declared `application/json-patch+json`/`text/application/json`, or bare-null padded with NBSP (proxy/WAF or wrong service; BA sends exactly `application/json` and exactly `null`): dead/revoked/health/mint NOT proven | mint self-revoked / state kept as the message says; investigate staging routing, re-run the same phase |
| baseline/verify FAIL (sign-in body shape) | mint body is not BA's exact `{redirect:false, token, user}` session JSON matching the resolved session (proxy/WAF rewriting, wrong app, or a two-factor intercept beside a live cookie): mint NOT proven as BA's | mint self-revoked; investigate staging routing/app, re-run from baseline |
| any FAIL (body is not exactly {...}) | counted body carries smuggled top-level extras beside the checked fields, or get-session resolves with no `user` object (proxy/WAF rewriting or wrong app): health/mint/preservation/revocation NOT proven as the real service's | mint self-revoked / state kept as the message says; investigate staging routing/app, re-run the same phase |
| any FAIL (duplicate JSON keys) | counted body repeats a JSON key (proxy/WAF rewriting or wrong app; the real `JSON.stringify` emitters never do): the passing value is only the last-wins reading, health/mint/preservation/revocation NOT proven | mint self-revoked / state kept as the message says; investigate staging routing/app, re-run the same phase |
| any FAIL (duplicate JSON keys in boot line/state/evidence) | boot-log line, state file, or a prior evidence line repeats a JSON key (hand-edited/corrupted artifact; logger/state/evidence writers are `JSON.stringify` and never repeat): attestation/state/evidence is only the last-wins reading, NOT proven | nothing minted/signed out behind it; paste the untouched full logger line, or start a fresh evidence file; a duplicate-key state is never edited back — finish/cleanup is impossible on it, so revoke the proof account's sessions via internal ops, then remove state and re-run from baseline |
| any FAIL (non-canonical JSON string escapes) | counted body, boot-log line, state file, or a prior evidence line spells a string with an escape `JSON.stringify` never emits (`\u0061`-style, `\/`, uppercase hex, escaped surrogate pair; proxy/WAF re-encoding, wrong app, or hand-edited artifact): the proof would attest a string raw-text readers never see, NOT proven | mint self-revoked / state kept as the message says; investigate staging routing/app, paste the untouched full logger line, or start a fresh evidence file; an escaped-spelling state is never edited back — revoke the proof account's sessions via internal ops, then remove state and re-run from baseline |
| any FAIL (evidence line is not a harness evidence record) | a prior evidence line is parseable JSON but not exactly the record shape the harness writes (missing/extra keys, `FAIL`/scalar line, phase/adapter/boot/token/expiry cross-fields no phase constructs; hand-edited/corrupted packet): the filed evidence is NOT proven harness proof | nothing minted/signed out behind it; start a fresh evidence file and re-run the sequence — never edit the line back into shape |
| any FAIL (fields outside the BA output shape) | get-session/sign-in inner session/user object carries a key outside the BA row shape (`session.adapter`, `user.isAdmin`, `user.password`; proxy/WAF rewriting or wrong app): mint/preservation NOT proven as the real service's | mint self-revoked / state kept as the message says; investigate staging routing/app, re-run the same phase |
| any FAIL (field types outside the BA output shape) | inner session/user values are not the BA column types (`emailVerified:"true"`, `banned:"false"`, `createdAt:123`), a date field is not canonical `toISOString()` spelling (offset `+06:00`/no-millis/µs form of the same instant; proxy/WAF re-encoding or wrong app), or the date instants order impossibly (`updatedAt` before `createdAt`, session `createdAt` after `expiresAt`, session predating its own user, session expiring more than the 7d `expiresIn` after its own `updatedAt`, or an empty/whitespace-padded identity string (`session.id:""`, `activeOrganizationId:""`, `impersonatedBy:"admin-1 "`, padded `user.id`/`session.userId`); wrong app or swapped created/updated / mixed-row / TZ-shifted / empty-string-default column mapping): mint/preservation NOT proven as the real service's | mint self-revoked / state kept as the message says; investigate staging routing/app, re-run the same phase |
| any FAIL (not private / group-world-accessible) | state/evidence dir not 0700 or file not 0600 | `chmod 700` dir / `chmod 600` file, re-run the same phase (nothing was minted) |

Any FAIL: never weaken an assertion to pass, never edit the state file,
never reuse a stale boot line (harness refuses all three).

## Evidence packet to file

7 PASS lines + `evidence.jsonl` + 3 boot lines + env diff (keys only,
no values/secrets) + restart timestamps + staging image/commit id.
State file must be gone (cleanup). Only then: DEC-27 soak monitoring
(pool ≤ `AUTH_DRIZZLE_POOL_MAX`, lockout/handoff errors) before any
production flip repeats this sequence in a low-traffic window.
