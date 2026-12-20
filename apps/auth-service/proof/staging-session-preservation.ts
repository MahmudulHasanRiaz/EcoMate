// Packet 37 batch F staging session-preservation proof harness,
// hardened packet 39 batch E + packet 40 batch F (preflight phase,
// redacted evidence JSONL, cookie-attribute fingerprint pin,
// private state-dir guard) + packet 42 batch F (no silent baseline
// overwrite, cleanup identity pin, 0700/0600 enforced on read and
// evidence append too, state/evidence paths pre-checked before any
// session is minted so a bad path cannot orphan a mint) + packet
// 43 batch F (unresolved = 200 bare JSON null ONLY — 401/200-HTML/
// 200-{} no longer fake tamper-rejection, already-dead cleanup or
// revocation; already-expired mint refused before state write;
// strict calendar-valid timestamps in boot line + state; duplicate
// session_data / cookieAttrs shape pinned; failed state write
// leaves no live-cookie tmp residue) + packet 44 batch F (no live
// session residue: the Prisma-minted baseline session is signed
// out + revocation-proven under Drizzle once preservation passes,
// instead of being orphaned when state is overwritten with the
// fresh mint; a mint that fails validation / state-write is
// self-revoked before the error propagates; mint expiry pinned to
// the 7d session config window; state exact key set; state and
// evidence paths must differ) + packet 45 batch F (a non-200
// sign-in that still carries a session_token cookie self-revokes —
// 44 F only revoked after a 200; mint expiry pinned both sides of
// the 7d window; sign-in body token must match the resolved
// session; every kept cookie pinned to the configured attrs
// HttpOnly/Secure(https)/Path=/ /SameSite=Lax/host-only, session_data
// included; boot line exact key set; get-session user.id vs
// session.userId disagreement fails closed) + packet 46 batch F
// (cookie LIFETIME pinned: Max-Age was excluded from the fingerprint
// and never validated, so a Max-Age=0/short/absent — dont-remember
// browser-session — mint passed while a real browser dropped it;
// exact cookie names + exact attribute-name set, duplicate/
// conflicting attrs refused; dont_remember / chunked session_data
// refused instead of silently dropped; JSON content-type required
// so a proxy text `null`/HTML page cannot fake unresolved; tamper
// control flips token part AND signature part; get-session field
// types pinned; prod-shaped host widened to prod<N>/prd) + packet
// 47 batch F (empty/clearing duplicate session cookies refused —
// live-then-clearing is what a browser honours, the harness used
// to replay the live copy; __Secure- prefix pinned on https +
// prefix consistency, useSecureCookies=true; cookie value charset
// pinned to BA's encodeURIComponent-signed / base64url-cache
// shape; get-session resolving while clearing the cookie, text
// /health, and non-JSON/non-success sign-out all fail closed;
// state cookieAttrs pinned to the exact configured attr set +
// phase/boot/mint-window shape so a corrupted state fails at read,
// before verify-drizzle revokes the baseline; evidence JSONL shape
// + regular-file paths pre-checked; prd<N> hosts, real UTC-offset
// bounds) + packet 48 batch F (counted-response cookie divergence:
// get-session may re-set only the same session_token pair / fresh
// 300s session_data; bare-null/sign-out setting a live session
// cookie fails closed) + packet 49 batch F (Set-Cookie parser
// differential: whitespace/bare session-cookie names a browser
// still honours refused instead of silently dropped; a
// whitespace-name mint self-revokes) + packet 50 batch F (folded/
// comma-joined Set-Cookie: a session-like segment after a comma
// in one header line refused instead of classified by the first
// cookie only; a folded mint self-revokes) + packet 51 batch F
// (/health session-cookie divergence: health runs first in every
// phase and sets no cookie in src/server.ts, yet its Set-Cookie
// went uninspected — any session cookie there now refuses proof)
// + packet 52 batch F (Clear-Site-Data cookies divergence: the
// one counted-response header that clears the browser jar with
// no Set-Cookie at all — refused on /health, get-session and
// sign-in, mint self-revoking; cache/storage-only ignored,
// sign-out clearing allowed) + packet 53 batch F (JSON shape
// exactness: exact application/json media type — json-patch /
// text/application/json no longer pass the 46 F pin — and bare
// null padded only by JSON whitespace, not NBSP trim) + packet
// 54 batch F (sign-in body exactness: a 200 application/json mint
// must carry BA's exact session JSON {redirect:false, token,
// user:{id,email}} matching the resolved session — garbage/null/
// token-less/mixed-user/redirect/2FA-intercept bodies beside a
// live cookie self-revoke instead of passing on cookie alone) +
// packet 55 batch F (counted-response body key exactness: every
// counted body must carry exactly its real top-level key set —
// /health {status,db}, sign-in {redirect,token,user}, get-session
// {session,user}, sign-out {success} — smuggled extras beside the
// checked fields, or a get-session with no user object, refuse
// proof / self-revoke the mint) + packet 56 batch F (duplicate
// JSON keys: JSON.parse is last-wins, so a repeated key collapsed
// to the exact 55 F set before any pin saw it, while first-wins
// readers see the other value — a duplicate key at any depth,
// escaped spelling included, in any counted body refuses proof /
// self-revokes the mint; JSON.stringify emitters never send one) +
// packet 57 batch F (duplicate JSON keys in the operator-side
// JSON too: the boot-log attestation line, the state file and
// prior evidence JSONL lines were still parsed last-wins, so a
// line naming adapter drizzle-then-prisma attested prisma while
// first-wins log readers see drizzle — logger/state/evidence
// emitters are JSON.stringify and never repeat a key) + packet
// 58 batch F (non-canonical JSON string escapes: a non-duplicate
// escaped spelling — "adapter":"pris\u006da", /health
// "status":"o\u006b", sign-in "token":"token-\u0031", state
// phase / evidence result likewise — passed every pin while
// raw-text readers see a different string than the proof
// attests; JSON.stringify's escape set is exact, so \/, \uXXXX
// of a printable char, uppercase hex and escaped surrogate
// pairs refuse proof / self-revoke the mint, canonical escapes
// and raw non-ASCII still pass) + packet 59 batch F (evidence
// record shape exactness: prior evidence lines were only
// JSON-parsed + dup/escape-scanned, so {"result":"PASS"},
// {"result":"FAIL"}, 123, null or a record smuggling a cookie
// field all passed as harness JSONL and the next PASS appended
// into that packet — every prior line must now be exactly the
// EvidenceRecord shape runPhase writes, phase/adapter/boot/
// token/expiry cross-fields included, and appendEvidenceFile
// refuses to write a record the next phase would refuse) +
// packet 60 batch F (inner session/user key exactness: 55 F
// pinned the counted bodies' top-level key sets but left the
// inner session/user objects open, so a smuggled adapter/
// isAdmin/password field one level down still passed —
// parseSessionOutput/parseUserOutput only strip returned:false
// fields, so the real inner keys are exactly the adapter
// row's scalar fields, core + platformRole + registered
// plugin schema fields; anything else refuses proof /
// self-revokes the mint, subsets still allowed) + packet
// 61 batch F (inner session/user field-type exactness: 60 F
// pinned the inner key sets but not the values, so
// emailVerified:"true", banned:"false" (truthy string),
// platformRole:["superadmin"], createdAt:123/"Dec 18 2026"
// or ipAddress:{} beside the checked id/email/token still
// passed — readers disagreeing on truthiness/type attest a
// different user/session than the proof; the prisma
// User/Session column types are exact, dates serialize as
// ISO instants, null only where the column is nullable) +
// packet 62 batch F (inner date-string canonical spelling:
// parseIsoStrict also accepts offset / no-millis /
// µs-fraction spellings of the same instant, which neither
// adapter emits — Prisma Date and Drizzle timestamp(3)
// date-mode both reach JSON.stringify as a JS Date, whose
// only spelling is canonical toISOString()) + packet 63
// batch F (inner date-order coherence: canonical-spelled
// dates in an impossible order — session updatedAt before
// createdAt or after expiresAt, user updatedAt before
// createdAt — still passed; no real row orders that way
// (@default(now) / @updatedAt, expiresIn after creation),
// and a swapped created/updated column mapping on the
// adapter flip is exactly the divergence that produces it) +
// packet 64 batch F (cross-object date coherence: 63 F
// ordered each object's dates internally, but a session
// predating its own user — session createdAt/updatedAt/
// expiresAt before user.createdAt — still passed; the
// session row FK-references the user row, so no real pair
// orders that way, and a user/session join or column
// mapping mixing rows on the flip emits exactly it) +
// packet 65 batch F (session lifetime-span coherence:
// 64 F ordered the pair, but a session expiring more than
// the 7d expiresIn after its own updatedAt still passed —
// BA 1.7.30 creation and sliding refresh both compute
// expiresAt = now + expiresIn before binding
// updatedAt = now, and every other session update only
// advances updatedAt, so no real row's span exceeds 7d on
// either adapter; an over-long span is exactly what a
// TZ-shifted updatedAt or a mixed-row expiresAt mapping
// on the flip emits) + packet 66 batch F (identity-string
// exactness: 61 F pinned the inner values to the column
// types, but session.id:"" / activeOrganizationId:"" /
// impersonatedBy:"admin-1 " / a padded user.id or
// session.userId beside a subset missing the other still
// passed; BA generateId and
// referenced user/org row ids are non-empty and unpadded,
// the nullable pair null-or-a-real-id never "", and a
// column mapping defaulting a missing join value to ""
// instead of null on the flip emits exactly it).
// Runbook:
// docs/STAGING-SESSION-PRESERVATION-RUNBOOK.md.
//
// PREP ONLY. This file changes no flags, restarts nothing and touches
// no database directly. An operator runs it against the STAGING auth
// host, flipping/rolling back the env + restarting auth BETWEEN
// phases (see docs/DRIZZLE-P37F-AUTH-PROOF.md):
//
//   baseline-prisma   flags OFF (exact Prisma path): sign in, save the
//                     minted cookie + token hash + expiry to a 0600
//                     state file.
//   verify-drizzle    after master+auth.adapter=true + restart: the
//                     SAME cookie must resolve the SAME token/expiry
//                     with disableCookieCache=true (forces the DB read;
//                     the 300s compact cookie cache must not be what
//                     "proves" preservation), a tampered cookie must
//                     NOT resolve (negative control), then a fresh
//                     sign-in mints the Drizzle-side cookie.
//   verify-rollback   after flag OFF + restart: the Drizzle-minted
//                     cookie resolves the same token/expiry on Prisma,
//                     tampered cookie again rejected.
//   cleanup           sign out, prove the cookie no longer resolves
//                     (revocation proof), delete state. Already-dead
//                     session: state still deleted, labelled as such.
//
// Fail-closed guards (39 E hardening over 37 F):
//  - exact confirm string, exact allowlisted host, https (http only
//    localhost), no URL credentials/query/path, prod-shaped host
//    refused even if allowlisted;
//  - boot-log attestation must be a full logger line (ts/level/
//    service/msg), fresh (<=24h, <=5min future), adapter matches the
//    phase, closures object is EXACTLY the 7 known closures with
//    auth.adapter as expected and every other closure OFF (one
//    closure at a time — an unrelated closure ON confounds proof);
//  - boot ts must strictly increase between phases, proving a real
//    restart happened (a replayed stale boot line cannot pass);
//  - state shape validated (hashes, phase, timestamps, cookie name),
//    state age < 1d updateAge window and expiry in future at verify;
//  - sign-in identity checked against the proof email; only
//    session_token/session_data cookies are kept, exactly one token;
//  - every fetch times out (15s); /health must report db ok;
//  - state write is atomic (tmp 0600 + rename + chmod), symlink
//    state path refused; secrets never printed (SHA-256 prefixes).
// The state file DOES contain the live cookie: 0600, delete via
// cleanup, never commit/share it. Adapter remains attested, never
// claimed as directly observed (/health does not expose it).
import { createHash, randomBytes } from 'node:crypto';
import {
  appendFileSync,
  chmodSync,
  closeSync,
  openSync,
  lstatSync,
  statSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const CONFIRM = 'staging-session-preservation';
export type Phase =
  | 'preflight'
  | 'baseline-prisma'
  | 'verify-drizzle'
  | 'verify-rollback'
  | 'cleanup';

export interface ProofState {
  version: 2;
  host: string;
  phase: Phase;
  cookie: string;
  tokenSha256: string;
  userIdSha256: string;
  expiresAt: string;
  mintedAt: string;
  /** Boot-log ts of the process that minted/verified this state. */
  bootTs: string;
  /**
   * Canonical Set-Cookie attributes of the minting sign-in (cookie
   * names + attributes only, never values; expires/max-age excluded
   * as they legitimately differ per mint). The Drizzle-side fresh
   * mint must match byte-for-byte: an adapter flip must not change
   * cookie security attributes.
   */
  cookieAttrs: string;
}

/** Redacted evidence record (never cookie/password/email). */
export interface EvidenceRecord {
  ts: string;
  phase: Phase;
  host: string;
  adapterAttested: 'prisma' | 'drizzle' | null;
  bootTs: string | null;
  tokenSha256: string | null;
  expiresAt: string | null;
  result: 'PASS';
}

export interface HarnessEnv {
  [key: string]: string | undefined;
}

/** The 7 auth closures (src/database/flags.ts); boot line must name all. */
export const KNOWN_CLOSURES = [
  'auth.adapter',
  'auth.social-handoff',
  'auth.impersonation-handoff',
  'auth.login-lockout',
  'auth.direct-reads',
  'auth.internal-writes',
  'auth.org-limits',
] as const;

const MAX_BOOT_AGE_MS = 24 * 60 * 60 * 1000;
const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;
const UPDATE_AGE_MS = 24 * 60 * 60 * 1000; // auth-options updateAge 1d
const SESSION_EXPIRES_IN_MS = 7 * 24 * 60 * 60 * 1000; // auth-options expiresIn 7d
const MINT_EXPIRY_MARGIN_MS = 60 * 60 * 1000; // rounding/clock margin over 7d
const FETCH_TIMEOUT_MS = 15_000;

const sha256 = (v: string): string =>
  createHash('sha256').update(v).digest('hex');

/**
 * Strict ISO-8601 instant parse (43 F). Date.parse alone accepts
 * "Dec 18 2026" and silently normalizes 2026-02-30 to Mar 2 —
 * neither is ever a real logger/state timestamp. Components are
 * calendar-validated; offset form allowed for the boot line.
 */
export function parseIsoStrict(value: unknown): number {
  if (typeof value !== 'string') return NaN;
  const m =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d+)?(Z|[+-]\d{2}:?\d{2})$/.exec(
      value,
    );
  if (!m) return NaN;
  const [y, mo, d, h, mi, s] = m.slice(1, 7).map(Number);
  const daysInMonth = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  if (
    mo < 1 || mo > 12 || d < 1 || d > daysInMonth ||
    h > 23 || mi > 59 || s > 59
  ) {
    return NaN;
  }
  if (m[8] !== 'Z') {
    const off = /([+-])(\d{2}):?(\d{2})/.exec(m[8])!;
    // 47 F: real UTC offsets run -12:00..+14:00; +14:59/-13:00 is
    // not a logger timestamp however parseable Date.parse finds it.
    const oh = Number(off[2]);
    const om = Number(off[3]);
    if (om > 59 || oh > 14 || (oh === 14 && om > 0) ||
        (off[1] === '-' && (oh > 12 || (oh === 12 && om > 0)))) {
      return NaN;
    }
  }
  return Date.parse(value);
}

/** State timestamps are harness-written toISOString() — canonical only. */
function isCanonicalIso(value: unknown): boolean {
  return (
    typeof value === 'string' &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) &&
    Number.isFinite(parseIsoStrict(value)) &&
    new Date(parseIsoStrict(value)).toISOString() === value
  );
}

/**
 * 55 F: exact top-level key set of a counted response body. The
 * checked fields alone passing left room for smuggled extras
 * beside them (a /health attesting an adapter, a sign-out
 * provider-logout url/redirect, a get-session needsRefresh) —
 * shapes the real emitters never send for this harness's
 * requests. Inner session/user keys are pinned by 60 F below.
 */
function hasExactKeys(value: unknown, keys: string[]): boolean {
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    JSON.stringify(Object.keys(value).sort()) ===
      JSON.stringify([...keys].sort())
  );
}

/**
 * 60 F: inner session/user key exactness. 55 F pinned the
 * top-level key sets but left the inner objects open, so the
 * smuggled attestation it refused at the top level
 * ({status,db,adapter}) still passed one level down
 * (session.adapter, user.isAdmin, user.password beside the
 * checked id/email/token). BA 1.7.30 parseSessionOutput/
 * parseUserOutput only strip returned:false fields
 * (filterOutputFields), so the real inner keys are exactly
 * the adapter row's scalar fields: core + auth-options
 * additionalFields (platformRole) + the registered plugins'
 * schema fields (organization activeOrganizationId, admin
 * impersonatedBy/role/banned/banReason/banExpires, twoFactor
 * twoFactorEnabled, phoneNumber phoneNumber/
 * phoneNumberVerified) — the prisma User/Session models.
 * Subsets stay allowed (optional fields may be absent/null
 * per row); a key outside the row shape is a proxy/wrong-app
 * body however exact its checked fields.
 */
const SESSION_OUTPUT_KEYS = [
  'id', 'expiresAt', 'token', 'createdAt', 'updatedAt',
  'ipAddress', 'userAgent', 'userId', 'activeOrganizationId',
  'impersonatedBy',
];
const USER_OUTPUT_KEYS = [
  'id', 'name', 'email', 'emailVerified', 'image', 'createdAt',
  'updatedAt', 'twoFactorEnabled', 'phoneNumber',
  'phoneNumberVerified', 'platformRole', 'role', 'banned',
  'banReason', 'banExpires',
];
function hasOnlyKeys(value: unknown, keys: string[]): boolean {
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).every((k) => keys.includes(k))
  );
}

/**
 * 61 F: inner field-TYPE exactness. 60 F pinned which inner
 * keys may appear; the values were still open, so a body
 * with emailVerified:"true", banned:"false" (a truthy
 * string), twoFactorEnabled:0, platformRole:["superadmin"],
 * image:42, ipAddress:{} or createdAt:123/"Dec 18 2026"
 * beside the checked id/email/token passed — while any
 * consumer reading those fields by truthiness/type sees a
 * different user/session than the proof attests (the
 * 56-58 F reader-disagreement class, value side). The real
 * types are the prisma User/Session column types: String /
 * Boolean / DateTime (JSON-serialized ISO instant — the
 * same contract expiresAt is already pinned to), null only
 * where the column is nullable. Absent stays allowed
 * (60 F subsets); present-but-wrong-typed refuses proof.
 *
 * 62 F: date SPELLING exactness, the level 61 F left open.
 * 61 F pinned date fields to a parseable ISO instant, but
 * parseIsoStrict also accepts offset forms
 * ("2026-12-25T06:00:00+06:00"), no-millis and µs-fraction
 * spellings of the same instant — none of which either
 * adapter ever emits: Prisma Date and Drizzle timestamp(3)
 * date-mode both reach JSON.stringify as a JS Date, whose
 * only spelling is canonical toISOString()
 * ("...T...sssZ", the form state timestamps already pin).
 * An offset/µs spelling beside the exact keys/types is a
 * re-encoding proxy/wrong-app body, and raw-text readers
 * (log grep, an operator comparing expiresAt across the
 * flip) see a different string than the proof attests —
 * the 58 F escape class in date form, and exactly the
 * TZ-form divergence (OID-1114 / process-TZ rendering)
 * the adapter flip must not introduce.
 */
type FieldKind = 'string' | 'boolean' | 'date';
const SESSION_FIELD_TYPES: Record<string, [FieldKind, boolean]> = {
  // [kind, nullable]
  id: ['string', false],
  expiresAt: ['date', false],
  token: ['string', false],
  createdAt: ['date', false],
  updatedAt: ['date', false],
  ipAddress: ['string', true],
  userAgent: ['string', true],
  userId: ['string', false],
  activeOrganizationId: ['string', true],
  impersonatedBy: ['string', true],
};
const USER_FIELD_TYPES: Record<string, [FieldKind, boolean]> = {
  id: ['string', false],
  name: ['string', false],
  email: ['string', false],
  emailVerified: ['boolean', false],
  image: ['string', true],
  createdAt: ['date', false],
  updatedAt: ['date', false],
  twoFactorEnabled: ['boolean', true],
  phoneNumber: ['string', true],
  phoneNumberVerified: ['boolean', false],
  platformRole: ['string', true],
  role: ['string', true],
  banned: ['boolean', true],
  banReason: ['string', true],
  banExpires: ['date', true],
};
function hasExactFieldTypes(
  value: unknown,
  spec: Record<string, [FieldKind, boolean]>,
): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  return Object.entries(value as Record<string, unknown>).every(
    ([k, v]) => {
      const field = spec[k];
      if (!field) return false; // 60 F key pin, defence in depth
      if (v === null) return field[1];
      // 62 F: canonical toISOString() spelling only (above).
      if (field[0] === 'date') return isCanonicalIso(v);
      return typeof v === field[0];
    },
  );
}

/**
 * 63 F: inner date-ORDER coherence, the level 62 F left
 * open. 62 F pinned each date field's spelling, but the
 * instants could still order impossibly beside the exact
 * keys/types/spellings: session createdAt after expiresAt,
 * session/user updatedAt before createdAt, session
 * updatedAt after expiresAt. No real row orders that way
 * on either adapter — BA creates the row with
 * createdAt = updatedAt = now (@default(now) / @updatedAt;
 * Drizzle schema declares no timestamp default, BA binds
 * the same explicit Dates), updates only advance updatedAt
 * (sliding refresh extends expiresAt with it), and
 * expiresAt is creation + expiresIn. An impossible order
 * is a proxy/wrong-app body — or exactly what a swapped
 * createdAt/updatedAt column mapping in the Drizzle schema
 * would emit after the flip for any row updated since
 * creation, which preservation must not attest as the same
 * session/user. Present fields only (60 F subsets stay
 * allowed; banExpires is deliberately unpinned — a lapsed
 * ban legitimately retains a past banExpires). Callers run
 * this after hasExactFieldTypes, so present dates are
 * already canonical instants.
 */
function hasCoherentDateOrder(
  value: unknown,
  chain: string[],
): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const row = value as Record<string, unknown>;
  let prev = -Infinity;
  for (const k of chain) {
    if (row[k] === undefined || row[k] === null) continue;
    const ms = parseIsoStrict(row[k]);
    if (!Number.isFinite(ms) || ms < prev) return false;
    prev = ms;
  }
  return true;
}

/**
 * 64 F: cross-object date coherence, the level 63 F left
 * open. 63 F ordered each object's dates internally, but
 * the pair could still order impossibly beside the exact
 * keys/types/spellings: a session created (or updated, or
 * even expiring) before its own user was created. No real
 * pair orders that way on either adapter — the session
 * row FK-references the user row (Session.userId -> User,
 * onDelete Cascade), so the user exists before any session
 * for it can be minted, updated or expire. A session
 * predating its user is a proxy/wrong-app body — or
 * exactly what a join/column mapping mixing user and
 * session rows in the Drizzle schema would emit after the
 * flip, which preservation must not attest as the same
 * session/user. Present fields only (60 F subsets stay
 * allowed: no user.createdAt, nothing to pin against;
 * user.updatedAt and banExpires are deliberately unpinned
 * against the session — a profile update or a lapsed ban
 * legitimately postdates/predates the session). Callers
 * run this after hasExactFieldTypes + hasCoherentDateOrder,
 * so present dates are already canonical instants.
 */
function hasCoherentCrossDateOrder(
  session: unknown,
  user: unknown,
): boolean {
  if (
    !session || typeof session !== 'object' || Array.isArray(session) ||
    !user || typeof user !== 'object' || Array.isArray(user)
  ) {
    return false;
  }
  const userCreated = (user as Record<string, unknown>).createdAt;
  if (userCreated === undefined || userCreated === null) return true;
  const userMs = parseIsoStrict(userCreated);
  if (!Number.isFinite(userMs)) return false;
  const row = session as Record<string, unknown>;
  for (const k of ['createdAt', 'updatedAt', 'expiresAt']) {
    if (row[k] === undefined || row[k] === null) continue;
    const ms = parseIsoStrict(row[k]);
    if (!Number.isFinite(ms) || ms < userMs) return false;
  }
  return true;
}

/**
 * 65 F: session lifetime-span coherence, the level 64 F
 * left open. 63/64 F ordered every date against its
 * neighbours, but the SPAN could still exceed the session
 * policy: expiresAt more than the 7d expiresIn after the
 * session's own updatedAt. No real row spans that way on
 * either adapter — BA 1.7.30 createSession computes
 * expiresAt = getDate(expiresIn) before binding
 * createdAt/updatedAt = new Date(), the sliding-refresh
 * updateSession likewise computes expiresAt before
 * updatedAt = new Date(), and every other session update
 * (setActiveOrganization, impersonation fields) only
 * advances updatedAt against an unchanged expiresAt,
 * shrinking the span. An over-long span is a proxy/
 * wrong-app body — or exactly what a TZ-shifted updatedAt
 * (Dhaka wall read as UTC, the OID-1114 divergence) or a
 * mixed-row expiresAt mapping in the Drizzle schema would
 * emit after the flip. Present fields only (60 F subsets
 * stay allowed: no updatedAt, nothing to pin against;
 * createdAt is deliberately unpinned — a refreshed
 * session legitimately expires more than 7d after it was
 * created). Callers run this after hasExactFieldTypes, so
 * present dates are already canonical instants.
 */
function hasCoherentSessionLifetime(session: unknown): boolean {
  if (!session || typeof session !== 'object' || Array.isArray(session)) {
    return false;
  }
  const row = session as Record<string, unknown>;
  if (row.updatedAt === undefined || row.updatedAt === null) return true;
  const updatedMs = parseIsoStrict(row.updatedAt);
  const expiresMs = parseIsoStrict(row.expiresAt);
  if (!Number.isFinite(updatedMs) || !Number.isFinite(expiresMs)) {
    return false;
  }
  return expiresMs - updatedMs <= SESSION_EXPIRES_IN_MS;
}

/**
 * 66 F: identity-string exactness, the level 65 F left
 * open. 61 F pinned the inner values to the column types,
 * but an identity field could still be a string no row
 * holds beside the exact keys/types/spellings/orderings/
 * span: session.id:"", activeOrganizationId:"",
 * impersonatedBy:"  " / "admin-1 ", or a whitespace-
 * padded user.id/session.userId beside a subset missing
 * the other (empty user.id already refuses as unresolved
 * and a padded user.id beside session.userId as 45 F
 * mixed identity, both earlier). No real row carries those
 * on either adapter — BA generateId ids and the user/org
 * row ids activeOrganizationId/impersonatedBy reference
 * are non-empty and unpadded, and the nullable pair is
 * null-or-a-real-id, never "". An empty/padded identity
 * is a proxy/wrong-app body — or exactly what a column
 * mapping defaulting a missing join value to "" (instead
 * of null) in the Drizzle schema would emit after the
 * flip, which preservation must not attest as the same
 * session/user. Present fields only (60 F subsets stay
 * allowed: absent id pins nothing; token/userId are
 * already required non-empty by the resolution pin).
 * Callers run this after hasExactFieldTypes, so present
 * identity fields are already strings or null.
 */
function hasExactIdentityStrings(
  session: unknown,
  user: unknown,
): boolean {
  if (
    !session || typeof session !== 'object' || Array.isArray(session) ||
    !user || typeof user !== 'object' || Array.isArray(user)
  ) {
    return false;
  }
  const pairs: Array<[Record<string, unknown>, string[]]> = [
    [
      session as Record<string, unknown>,
      ['id', 'userId', 'activeOrganizationId', 'impersonatedBy'],
    ],
    [user as Record<string, unknown>, ['id']],
  ];
  return pairs.every(([row, fields]) =>
    fields.every((k) => {
      const v = row[k];
      if (v === undefined || v === null) return true;
      return typeof v === 'string' && v.length > 0 && v === v.trim();
    }),
  );
}

/**
 * 56 F: duplicate keys anywhere in a counted JSON body
 * (57 F: same scan for boot line / state / evidence JSON).
 * JSON.parse is last-wins, so {"status":"degraded","status":
 * "ok"} collapsed to the exact 55 F key set with the passing
 * value before any pin saw it — while first-wins readers
 * (some proxies/WAFs/log pipelines) read "degraded": the proof
 * would attest a body no two readers agree on. Every real
 * emitter here is JSON.stringify (BA/better-call, src/server.ts
 * sendJson), which can never repeat a key. Scans the raw text
 * (the parsed value has already lost the duplicates), decoding
 * string escapes so "tok\u0065n" still collides with "token";
 * key-like text inside a string value is not a key. Only run
 * on text JSON.parse already accepted, so the grammar below
 * may assume well-formed JSON. Over-deep nesting (>100; real
 * bodies nest ~3) fails closed as ambiguous.
 *
 * 58 F: the same scan also flags non-canonical string escapes.
 * A non-duplicate escaped spelling ("pris\u006da", "o\u006b",
 * "token-\u0031", "P\u0041SS") passed every pin while
 * raw-text readers (log grep, WAF/proxy rules) see a different
 * string than the proof attests. JSON.stringify's escape set
 * is exact: \" \\ \b \f \n \r \t, \u00XX (lowercase hex)
 * for the other control chars, \udXXX only for a LONE
 * surrogate — never \/, never \uXXXX of a printable/non-ASCII
 * char, never uppercase hex, never an escaped surrogate pair
 * (the raw char is emitted). Anything else was re-encoded by
 * something that is not the real emitter.
 */
function scanJsonText(text: string): {
  duplicateKeys: boolean;
  nonCanonicalEscapes: boolean;
} {
  let i = 0;
  let nonCanonicalEscapes = false;
  const ws = (): void => {
    while (i < text.length && ' \t\r\n'.includes(text[i])) i++;
  };
  const parseString = (): string => {
    const start = i;
    i++; // opening quote
    while (i < text.length) {
      const c = text[i];
      if (c === '\\') {
        const e = text[i + 1];
        if (e === 'u') {
          const hex = text.slice(i + 2, i + 6);
          const code = Number.parseInt(hex, 16);
          const isControlWithoutShortEscape =
            code <= 0x1f && ![0x08, 0x09, 0x0a, 0x0c, 0x0d].includes(code);
          const isHighSurrogate = code >= 0xd800 && code <= 0xdbff;
          const isLowSurrogate = code >= 0xdc00 && code <= 0xdfff;
          if (isHighSurrogate && text.slice(i + 6, i + 8) === '\\u') {
            const next = Number.parseInt(text.slice(i + 8, i + 12), 16);
            if (next >= 0xdc00 && next <= 0xdfff) {
              // Escaped pair: stringify emits the raw char.
              nonCanonicalEscapes = true;
              i += 12;
              continue;
            }
          }
          if (
            !/^[0-9a-f]{4}$/.test(hex) ||
            !(isControlWithoutShortEscape || isHighSurrogate || isLowSurrogate)
          ) {
            nonCanonicalEscapes = true;
          }
          i += 6;
          continue;
        }
        // \/ is valid JSON but stringify never emits it; the
        // short escapes it does emit are \" \\ \b \f \n \r \t.
        if (!'"\\bfnrt'.includes(e)) nonCanonicalEscapes = true;
        i += 2;
        continue;
      }
      i++;
      if (c === '"') break;
    }
    try {
      return JSON.parse(text.slice(start, i)) as string;
    } catch {
      return text.slice(start, i);
    }
  };
  const parseValue = (depth: number): boolean => {
    if (depth > 100) return true;
    ws();
    const c = text[i];
    if (c === '{') {
      i++;
      const keys = new Set<string>();
      let dup = false;
      ws();
      if (text[i] === '}') {
        i++;
        return false;
      }
      for (;;) {
        ws();
        const key = parseString();
        if (keys.has(key)) dup = true;
        keys.add(key);
        ws();
        i++; // ':'
        if (parseValue(depth + 1)) dup = true;
        ws();
        if (text[i] === ',') {
          i++;
          continue;
        }
        i++; // '}'
        return dup;
      }
    }
    if (c === '[') {
      i++;
      let dup = false;
      ws();
      if (text[i] === ']') {
        i++;
        return false;
      }
      for (;;) {
        if (parseValue(depth + 1)) dup = true;
        ws();
        if (text[i] === ',') {
          i++;
          continue;
        }
        i++; // ']'
        return dup;
      }
    }
    if (c === '"') {
      parseString();
      return false;
    }
    while (i < text.length && !',}] \t\r\n'.includes(text[i])) i++;
    return false;
  };
  const duplicateKeys = parseValue(0);
  return { duplicateKeys, nonCanonicalEscapes };
}

/**
 * 56-58 F: the raw-text JSON issue a counted body / boot line /
 * state / evidence line carries, as the phrase error messages
 * interpolate ("... carries duplicate JSON keys" /
 * "... carries non-canonical JSON string escapes"), or null.
 * Duplicate wins when both are present (an escaped duplicate
 * key is both).
 */
function jsonTextIssue(text: string): string | null {
  const { duplicateKeys, nonCanonicalEscapes } = scanJsonText(text);
  if (duplicateKeys) return 'duplicate JSON keys';
  if (nonCanonicalEscapes) return 'non-canonical JSON string escapes';
  return null;
}

export function expectedAdapter(
  phase: Phase,
  env: HarnessEnv = {},
): 'prisma' | 'drizzle' | null {
  if (phase === 'baseline-prisma' || phase === 'verify-rollback') return 'prisma';
  if (phase === 'verify-drizzle') return 'drizzle';
  if (phase === 'preflight') {
    const want = env.AUTH_STAGING_EXPECT_ADAPTER;
    if (want !== 'prisma' && want !== 'drizzle') {
      throw new Error(
        'preflight requires AUTH_STAGING_EXPECT_ADAPTER=prisma|drizzle (the adapter the current boot line must attest)',
      );
    }
    return want;
  }
  return null;
}

export interface ValidatedEnv {
  url: URL;
  bootTs: string | null;
  adapter: 'prisma' | 'drizzle' | null;
}

/** Validate every guard; throws with an operator-actionable message. */
export function validateEnvDetailed(
  env: HarnessEnv,
  phase: Phase,
  nowMs: number = Date.now(),
): ValidatedEnv {
  if (env.AUTH_STAGING_PROOF_CONFIRM !== CONFIRM) {
    throw new Error(`set AUTH_STAGING_PROOF_CONFIRM=${CONFIRM} to run`);
  }
  const raw = env.AUTH_STAGING_BASE_URL;
  if (!raw) throw new Error('AUTH_STAGING_BASE_URL is required');
  const url = new URL(raw);
  if (url.username || url.password) throw new Error('base URL must not carry credentials');
  if (url.search || url.hash) throw new Error('base URL must not carry query/hash');
  if (url.pathname !== '/' && url.pathname !== '') {
    throw new Error('base URL must be an origin only (no path)');
  }
  const isLocal = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
  if (url.protocol !== 'https:' && !(isLocal && url.protocol === 'http:')) {
    throw new Error('base URL must be https (http only for localhost rehearsal)');
  }
  const allowed = env.AUTH_STAGING_ALLOWED_HOST;
  if (!allowed) throw new Error('AUTH_STAGING_ALLOWED_HOST is required (exact host)');
  if (url.host !== allowed) {
    throw new Error(`host ${url.host} != AUTH_STAGING_ALLOWED_HOST ${allowed}`);
  }
  if (!isLocal && /(^|[.-])(prod(uction)?\d*|prd\d*)([.-]|$)/i.test(url.hostname)) {
    throw new Error(`host ${url.hostname} looks like production; staging proof only`);
  }
  const adapter = expectedAdapter(phase, env);
  if (!adapter) return { url, bootTs: null, adapter: null };
  const line = env.AUTH_STAGING_ADAPTER_LOG_LINE;
  if (!line) {
    throw new Error(
      'AUTH_STAGING_ADAPTER_LOG_LINE is required: paste the full auth.database.adapter boot log line from the CURRENT staging process',
    );
  }
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(line) as Record<string, unknown>;
  } catch {
    throw new Error('AUTH_STAGING_ADAPTER_LOG_LINE is not JSON');
  }
  // 57 F: duplicate keys collapse last-wins before the exact-key
  // pin below (56 F, attestation side): "adapter":"drizzle",
  // "adapter":"prisma" attests prisma here while first-wins log
  // pipelines read drizzle, and a closures auth.adapter
  // true-then-false hides a closure ON the same way. The logger
  // (src/logger.ts) is JSON.stringify and never repeats a key.
  // 58 F: a non-duplicate escaped spelling ("pris\u006da")
  // attests prisma here while raw-text log readers never see
  // that string; stringify never emits that escape either.
  const bootIssue = jsonTextIssue(line);
  if (bootIssue) {
    throw new Error(
      `boot log line carries ${bootIssue}; paste the full logger line`,
    );
  }
  // 45 F: logger emits exactly these 6 keys (src/logger.ts +
  // src/auth.ts); a pasted line with smuggled extra fields is not
  // the real boot line.
  const BOOT_KEYS = ['adapter', 'closures', 'level', 'msg', 'service', 'ts'];
  if (
    JSON.stringify(Object.keys(parsed).sort()) !== JSON.stringify(BOOT_KEYS)
  ) {
    throw new Error('boot log line keys are not exactly the logger-written set; paste the full logger line');
  }
  if (parsed.msg !== 'auth.database.adapter') {
    throw new Error('boot log line msg != auth.database.adapter');
  }
  if (parsed.service !== 'auth-service' || parsed.level !== 'info') {
    throw new Error('boot log line must be the full logger line (service=auth-service, level=info)');
  }
  // Logger emits ISO-8601; Date.parse alone also accepts e.g.
  // "Dec 18 2026" (42 F) and normalizes 2026-02-30 (43 F) —
  // neither is ever a real boot line.
  const ts = parseIsoStrict(parsed.ts);
  if (!Number.isFinite(ts)) {
    throw new Error('boot log line ts missing/unparseable; paste the full logger line');
  }
  if (ts - nowMs > MAX_CLOCK_SKEW_MS) {
    throw new Error('boot log ts is in the future; wrong line or clock skew');
  }
  if (nowMs - ts > MAX_BOOT_AGE_MS) {
    throw new Error('boot log ts older than 24h; restart auth and paste the current boot line');
  }
  if (parsed.adapter !== adapter) {
    throw new Error(
      `boot log adapter=${String(parsed.adapter)} but phase ${phase} requires ${adapter}; flip/restart first`,
    );
  }
  const closures = parsed.closures as Record<string, unknown> | undefined;
  if (!closures || typeof closures !== 'object') {
    throw new Error('boot log closures missing');
  }
  const names = Object.keys(closures).sort();
  if (JSON.stringify(names) !== JSON.stringify([...KNOWN_CLOSURES].sort())) {
    throw new Error(
      `boot log closures must be exactly the 7 known closures, got ${names.join(',')}`,
    );
  }
  for (const name of KNOWN_CLOSURES) {
    const want = name === 'auth.adapter' && adapter === 'drizzle';
    if (closures[name] !== want) {
      throw new Error(
        `boot log closures["${name}"]=${String(closures[name])}, want ${want}; one closure at a time, adapter proof requires all others OFF`,
      );
    }
  }
  return { url, bootTs: new Date(ts).toISOString(), adapter };
}

export function validateEnv(env: HarnessEnv, phase: Phase, nowMs?: number): URL {
  return validateEnvDetailed(env, phase, nowMs).url;
}

const PHASES: Phase[] = [
  'preflight',
  'baseline-prisma',
  'verify-drizzle',
  'verify-rollback',
  'cleanup',
];

/** Strict state shape; a corrupted/hand-edited state fails closed. */
export function parseState(raw: unknown): ProofState {
  const s = raw as Partial<ProofState> | null;
  if (!s || typeof s !== 'object') throw new Error('state file is not an object');
  // 44 F: exact key set — a hand-edited state smuggling extra
  // fields (or dropping one, caught below) fails closed.
  const STATE_KEYS = [
    'version', 'host', 'phase', 'cookie', 'tokenSha256',
    'userIdSha256', 'expiresAt', 'mintedAt', 'bootTs', 'cookieAttrs',
  ];
  if (
    JSON.stringify(Object.keys(s).sort()) !==
    JSON.stringify([...STATE_KEYS].sort())
  ) {
    throw new Error('state keys are not exactly the harness-written set; re-run baseline');
  }
  if (s.version !== 2) throw new Error('state version != 2; re-run baseline');
  if (!s.host || typeof s.host !== 'string') throw new Error('state host missing');
  // 47 F: cleanup is never a harness-written state phase either.
  if (
    !s.phase || s.phase === 'preflight' || s.phase === 'cleanup' ||
    !PHASES.includes(s.phase)
  ) {
    throw new Error('state phase invalid');
  }
  if (!s.cookieAttrs || typeof s.cookieAttrs !== 'string') {
    throw new Error('state cookieAttrs missing; re-run baseline');
  }
  if (!s.cookie || typeof s.cookie !== 'string') {
    throw new Error('state cookie has no session_token');
  }
  // 42 F: the state cookie goes verbatim into a Cookie header. Only
  // the session_token/session_data pairs cookiePair() kept may be
  // present, exactly one token, no CR/LF/control header injection.
  if (/[\u0000-\u001f\u007f]/.test(s.cookie)) {
    throw new Error('state cookie contains control characters; re-run baseline');
  }
  const pairs = s.cookie.split(';').map((x) => x.trim()).filter(Boolean);
  const names = pairs.map((pair) => pair.slice(0, pair.indexOf('=')));
  if (
    pairs.some((pair) => pair.indexOf('=') <= 0 || pair.indexOf('=') === pair.length - 1) ||
    // 47 F: value charset is BA's shape only (signed token =
    // encodeURIComponent(token.signature), session_data = compact
    // base64url). A space/quote/comma value parses differently in
    // a browser jar than in this replay header.
    pairs.some(
      (pair) => !/^[A-Za-z0-9._%-]+$/.test(pair.slice(pair.indexOf('=') + 1)),
    ) ||
    // 47 F: BA prefixes token+data identically (useSecureCookies);
    // a mixed-prefix state was never harness-written.
    new Set(names.map((n) => n.startsWith('__Secure-'))).size !== 1 ||
    // 46 F: exact BA names only (default prefix better-auth,
    // __Secure- when useSecureCookies) — an arbitrary
    // *session_token cookie is not the configured session cookie.
    names.some((n) => !/^(?:__Secure-)?better-auth\.session_(token|data)$/.test(n)) ||
    names.filter((n) => /session_token$/.test(n)).length !== 1 ||
    // 43 F: duplicate session_data replay is ambiguous (server may
    // read either copy); cookiePair() never keeps two.
    new Set(names).size !== names.length
  ) {
    throw new Error('state cookie must hold exactly one session_token (plus optional session_data); re-run baseline');
  }
  // 43 F: cookieAttrs is printed on flip mismatch — pin its exact
  // harness shape (one entry per cookie name, attributes only) so
  // a hand-edited state cannot smuggle control/log-injection text
  // or an attrs set that does not describe the saved cookie.
  const attrEntries = s.cookieAttrs.split(' ');
  const attrNames = attrEntries.map((e) => e.slice(0, e.indexOf('[')));
  if (
    // 47 F: exact configured attr set (sorted, as cookiePair
    // writes it; secure absent only on the http-localhost
    // rehearsal shape). `[httponly]` / unsorted / smuggled attrs
    // used to pass read and only fail the flip comparison in
    // verify-drizzle AFTER the baseline session was revoked —
    // a corrupted state destroyed the sequence instead of
    // failing closed at read.
    attrEntries.some(
      (e) =>
        !/^(?:__Secure-)?better-auth\.session_(token|data)\[httponly;path=\/;samesite=lax(;secure)?\]$/.test(e),
    ) ||
    JSON.stringify([...attrNames].sort()) !==
      JSON.stringify([...names].sort())
  ) {
    throw new Error('state cookieAttrs malformed or does not match state cookie; re-run baseline');
  }
  for (const k of ['tokenSha256', 'userIdSha256'] as const) {
    if (!/^[0-9a-f]{64}$/.test(s[k] ?? '')) throw new Error(`state ${k} malformed`);
  }
  for (const k of ['expiresAt', 'mintedAt', 'bootTs'] as const) {
    // 43 F: harness writes canonical toISOString() only; slack
    // forms ("Dec 18 2026", Feb-30-normalized) fail closed.
    if (!isCanonicalIso(s[k])) {
      throw new Error(`state ${k} missing/unparseable; re-run baseline`);
    }
  }
  if (Date.parse(s.mintedAt!) >= Date.parse(s.expiresAt!)) {
    throw new Error('state mintedAt >= expiresAt; re-run baseline');
  }
  // 47 F: harness-written shape — the mint happens after the boot
  // it attests, and expiresAt-mintedAt is the 7d config window
  // validateMint pinned. Anything else is hand-edited/corrupted
  // and must fail at read, not mid-sequence.
  if (Date.parse(s.bootTs!) - Date.parse(s.mintedAt!) > MAX_CLOCK_SKEW_MS) {
    throw new Error('state bootTs after mintedAt; re-run baseline');
  }
  if (
    Math.abs(
      Date.parse(s.expiresAt!) - Date.parse(s.mintedAt!) -
        SESSION_EXPIRES_IN_MS,
    ) > MINT_EXPIRY_MARGIN_MS
  ) {
    throw new Error('state expiresAt-mintedAt is not the 7d session window; re-run baseline');
  }
  return s as ProofState;
}

interface SessionBody {
  /** Sign-in response body token (must match the resolved session). */
  token?: string;
  /** BA sign-in/email success: redirect=false (no callbackURL sent). */
  redirect?: unknown;
  /** Two-factor intercept shape; never beside a live mint (54 F). */
  twoFactorRedirect?: unknown;
  session?: { token?: string; expiresAt?: string; userId?: string };
  user?: { id?: string; email?: string };
  status?: string;
  db?: string;
  /** BA sign-out body ({success:true}). */
  success?: boolean;
}

type FetchFn = typeof fetch;

async function call(
  fetchFn: FetchFn,
  url: URL,
  path: string,
  init: { method?: string; body?: unknown; cookie?: string } = {},
): Promise<{
  status: number;
  json: SessionBody | null;
  setCookie: string[];
  /** Body was exactly bare JSON `null` (BA session-less shape). */
  bareNull: boolean;
  /** 46 F: response declared a JSON content-type. */
  isJson: boolean;
  /** 52 F: Clear-Site-Data named cookies/* (browser jar wipe). */
  clearSiteDataCookies: boolean;
  /** 56-58 F: raw-body JSON text issue phrase, or null. */
  jsonTextIssue: string | null;
}> {
  const headers: Record<string, string> = {
    origin: url.origin,
    'content-type': 'application/json',
  };
  if (init.cookie) headers.cookie = init.cookie;
  let res: Response;
  try {
    res = await fetchFn(`${url.origin}${path}`, {
      method: init.method ?? (init.body !== undefined ? 'POST' : 'GET'),
      headers,
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      redirect: 'manual',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch (err) {
    // Never echo headers/cookie/password into the error.
    throw new Error(
      `request ${path.split('?')[0]} failed (${err instanceof Error ? err.name : 'error'}); staging unreachable or timed out`,
    );
  }
  const text = await res.text();
  let json: SessionBody | null = null;
  try {
    json = JSON.parse(text) as SessionBody;
  } catch {
    json = null;
  }
  // 53 F: exact media type, not a substring/word-boundary match:
  // \bapplication/json\b also matched application/json-patch+json
  // and text/application/json, so a proxy/WAF JSON-ish response
  // passed the 46 F pin on every counted response. BA/better-call
  // and src/server.ts only ever send application/json (parameters
  // like charset allowed, case-insensitive per RFC 9110).
  const isJson =
    (res.headers.get('content-type') ?? '')
      .split(';')[0]
      .trim()
      .toLowerCase() === 'application/json';
  // 52 F: Clear-Site-Data is the one response header that moves
  // the browser jar with no Set-Cookie at all: "cookies" (or
  // "*") makes a browser delete every cookie for the origin,
  // while this fetch ignores the header and the harness keeps
  // replaying the saved cookie — the 47/48/51 F divergence in
  // header form. The real auth service never sends it (no src/
  // emitter). Parsed here, judged by each caller: sign-in must
  // self-revoke its mint first, sign-out clearing is allowed.
  // Cache/storage-only values never touch cookies. Tokens are
  // spec-quoted strings; unquoted/single-quoted forms are
  // refused too (fail closed on a header no real emitter sends).
  const clearSiteDataCookies = (res.headers.get('clear-site-data') ?? '')
    .split(',')
    .some((t) => {
      const v = t.trim().replace(/^["']|["']$/g, '').toLowerCase();
      return v === 'cookies' || v === '*';
    });
  return {
    status: res.status,
    json,
    setCookie: res.headers.getSetCookie?.() ?? [],
    // 46 F: a proxy/WAF text/plain `null` is not BA's session-less
    // shape and must not fake unresolved/revoked. 53 F: only JSON
    // whitespace (space/tab/CR/LF) may pad it — text.trim() also
    // strips NBSP/other Unicode whitespace JSON forbids, so an
    // NBSP-padded `null` no JSON parser accepts (json above
    // is null) still faked already-dead cleanup.
    bareNull: isJson && /^[ \t\r\n]*null[ \t\r\n]*$/.test(text),
    isJson,
    clearSiteDataCookies,
    // 56 F: only meaningful once JSON.parse accepted the body
    // (json null = bare-null or unparseable, both pinned
    // elsewhere); judged by each caller like Clear-Site-Data.
    // 58 F: non-canonical escapes ride the same field.
    jsonTextIssue: json !== null ? jsonTextIssue(text) : null,
  };
}

interface SessionSetCookie {
  pair: string;
  name: string;
  value: string;
  /** Sorted attribute strings, max-age excluded (fingerprint). */
  attrs: string[];
  /** Empty value or Max-Age<=0: BA's clearing shape. */
  clearing: boolean;
}

/** Names whose presence in a response can move the session jar. */
function sessionLikeName(name: string): boolean {
  return (
    /^(?:__Secure-)?better-auth\.dont_remember$/.test(name) ||
    /session_(token|data)(\.\d+)?$/.test(name)
  );
}

/**
 * Parse + pin ONE Set-Cookie entry against the configured BA
 * cookie shape (45/46/47 F rules, shared by mint and counted
 * responses 48 F). Returns null for non-session cookies and for
 * an emptied dont_remember (BA clearing a prior one). With
 * allowClearing, a clearing session cookie is returned flagged
 * instead of refused (bare-null/sign-out legitimately clear);
 * live entries are always fully pinned (name, value charset,
 * exact attr set, lifetime, HttpOnly/Secure/Path=/ /SameSite=Lax/
 * host-only, __Secure- prefix on https).
 */
function parseSessionSetCookie(
  sc: string,
  url: URL,
  allowClearing: boolean,
): SessionSetCookie | null {
  const parts = sc.split(';').map((x) => x.trim());
  const pair = parts[0];
  const eq = pair.indexOf('=');
  // 49 F: classify by the name a BROWSER stores, not the raw
  // bytes. RFC 6265bis trims leading/trailing WSP from the
  // cookie name and treats a bare name (no '=') as that name
  // with an empty value, so `session_token =rotated` overwrites
  // the jar entry and bare `session_token; Max-Age=0` clears
  // it — both used to be silently dropped here (eq<=0 / exact-
  // name regex on the untrimmed name) while the replayed old
  // cookie kept passing, the 48 F divergence in parser-
  // differential form. BA's serializer only ever emits the
  // canonical `name=value` (expireCookie: `name=; Max-Age=0`),
  // so a session-like cookie in any other form refuses proof.
  // Non-session cookies keep being ignored in any form.
  const rawName = eq < 0 ? pair : pair.slice(0, eq);
  const name = rawName.trim();
  const value = eq < 0 ? '' : pair.slice(eq + 1);
  // 50 F: folded/comma-joined Set-Cookie. A proxy/header folder
  // can join several cookies into ONE header line; Node's
  // getSetCookie() does not split a folded line back apart, so
  // classifying only the first cookie silently dropped a
  // session segment after the comma (`foo=bar; Path=/,
  // session_token=rotated`, or dont_remember=false first, which
  // returned early below) while agents that split folded
  // headers stored it — the 48/49 F jar divergence in folded
  // form. BA emits one Set-Cookie header per cookie, never a
  // folded line. A comma inside a non-session Expires value
  // (`Expires=Wed, 21 Oct ...`) is not a session segment and
  // stays ignored, as does a folded pair of non-session cookies.
  for (const segment of sc.split(',').slice(1)) {
    const segPair = segment.split(';')[0].trim();
    const segEq = segPair.indexOf('=');
    const segName = (segEq < 0 ? segPair : segPair.slice(0, segEq)).trim();
    if (sessionLikeName(segName)) {
      throw new Error(
        `response returned folded/comma-joined ${segName} cookie (session segment after a comma in one Set-Cookie line); refusing proof`,
      );
    }
  }
  if (!sessionLikeName(name)) return null;
  if (eq <= 0 || rawName !== name) {
    throw new Error(
      `response returned non-canonical ${name} cookie (whitespace/bare name a browser still honours); refusing proof`,
    );
  }
  // 46 F: cookies the harness used to silently drop. A live
  // dont_remember means the mint is a browser-session cookie a
  // real browser drops on close (BA also strips its Max-Age);
  // chunked session_data.* means the replayed header is not the
  // cookie set the browser holds. An emptied dont_remember is
  // BA clearing a prior one and is fine.
  if (/^(?:__Secure-)?better-auth\.dont_remember$/.test(name)) {
    if (value !== '' && value !== 'false' && value !== '0') {
      throw new Error('response set dont_remember (browser-session mint); refusing proof');
    }
    return null;
  }
  if (/session_(token|data)\.\d+$/.test(name)) {
    throw new Error(`response returned chunked ${name} cookie; refusing proof`);
  }
  if (!/session_(token|data)$/.test(name)) return null;
  // 46 F: exact BA names only (see parseState).
  if (!/^(?:__Secure-)?better-auth\.session_(token|data)$/.test(name)) {
    throw new Error(`response returned unexpected session cookie name ${name}; refusing proof`);
  }
  // 47 F: an empty session cookie is BA's CLEARING shape
  // (expireCookie). It used to be skipped before the duplicate
  // check, so live-then-clearing passed and the harness
  // replayed a cookie a real browser had just deleted.
  if (value === '' && !allowClearing) {
    throw new Error(`sign-in returned an empty/clearing ${name} cookie; refusing proof`);
  }
  // 47 F: value charset = BA's shape only (see parseState).
  if (value !== '' && !/^[A-Za-z0-9._%-]+$/.test(value)) {
    throw new Error(`${name} cookie value is not the BA signed/cache shape; refusing proof`);
  }
  // Attributes only, never values; max-age excluded from the
  // fingerprint but value-pinned below (46 F). Duplicates are
  // kept here so conflicting repeats (Path=/api; Path=/,
  // SameSite=None; SameSite=Lax — browser last-wins, sorted
  // fingerprint order-blind) can be refused, not deduped away.
  const rawAttrs = parts.slice(1).map((a) => a.toLowerCase()).filter(Boolean);
  const attrNames = rawAttrs.map((a) => a.split('=')[0]);
  if (new Set(attrNames).size !== attrNames.length) {
    throw new Error(`${name} cookie carries duplicate attributes; refusing proof`);
  }
  if (rawAttrs.some((a) => a.startsWith('domain='))) {
    throw new Error(`${name} cookie carries a Domain scope (config is host-only); refusing proof`);
  }
  // 46 F: exact attribute-name set BA's serializer emits
  // (better-call serializeCookieValue + auth-options); Expires/
  // Partitioned/Priority/anything else is not the configured
  // cookie, however harmless it looks.
  const ALLOWED_ATTRS = ['max-age', 'path', 'httponly', 'secure', 'samesite'];
  const unknown = attrNames.filter((a) => !ALLOWED_ATTRS.includes(a));
  if (unknown.length > 0) {
    throw new Error(`${name} cookie carries unexpected attribute ${unknown[0]}; refusing proof`);
  }
  const maxAgeRaw = rawAttrs.find((a) => a.startsWith('max-age='))?.slice(8);
  const clearing =
    value === '' ||
    (maxAgeRaw !== undefined &&
      /^-?\d+$/.test(maxAgeRaw) &&
      Number(maxAgeRaw) <= 0);
  if (clearing && allowClearing) {
    return { pair, name, value, attrs: [], clearing: true };
  }
  // 46 F: lifetime pin. Max-Age was excluded and never checked:
  // Max-Age=0/short/absent passed both phases while a browser
  // dropped the cookie immediately / on close. BA sets
  // session_token maxAge=expiresIn (7d) and session_data
  // maxAge=cookieCache.maxAge (300s) on every mint.
  const wantMaxAge = /session_token$/.test(name) ? 7 * 24 * 3600 : 300;
  const maxAgeMargin = /session_token$/.test(name) ? 3600 : 60;
  if (
    maxAgeRaw === undefined ||
    !/^\d+$/.test(maxAgeRaw) ||
    Math.abs(Number(maxAgeRaw) - wantMaxAge) > maxAgeMargin
  ) {
    throw new Error(
      `${name} cookie Max-Age=${maxAgeRaw ?? '(absent)'} is not the configured ${wantMaxAge}s lifetime; refusing proof`,
    );
  }
  const attrs = rawAttrs.filter((a) => !a.startsWith('max-age=')).sort();
  return { pair, name, value, attrs, clearing: false };
}

/**
 * 45/47 F attr pin, separate from parse so cookiePair keeps the
 * original precedence (lifetime of every cookie before attrs).
 */
function pinSessionCookieAttrs(entry: SessionSetCookie, url: URL): void {
  const { name, attrs } = entry;
  // Pin EVERY kept cookie (session_data included) to the
  // configured attrs (auth-options: useSecureCookies, sameSite lax,
  // httpOnly, secure, crossSubDomainCookies OFF = host-only, BA
  // default Path=/). The flip comparison only proves attrs did not
  // CHANGE; a baseline mint already carrying Path=/api, a Domain=
  // scope or SameSite=None would pass both phases while a real
  // browser never sends that cookie the way the harness replays it.
  if (!attrs.includes('httponly')) {
    throw new Error(`${name} cookie missing HttpOnly; refusing proof`);
  }
  if (url.protocol === 'https:' && !attrs.includes('secure')) {
    throw new Error(`${name} cookie missing Secure on https; refusing proof`);
  }
  if (!attrs.includes('path=/')) {
    throw new Error(`${name} cookie Path is not /; refusing proof`);
  }
  if (!attrs.includes('samesite=lax')) {
    throw new Error(`${name} cookie SameSite is not Lax; refusing proof`);
  }
  // 47 F: auth-options useSecureCookies=true, so BA 1.7.30
  // always mints the __Secure- prefixed name (cookies/index.mjs
  // secureCookiePrefix). An unprefixed https mint is a different
  // app/proxy shape, however good its attrs; token+data prefix
  // must also agree (checked by callers for the http rehearsal).
  if (url.protocol === 'https:' && !name.startsWith('__Secure-')) {
    throw new Error(`${name} cookie missing __Secure- prefix on https; refusing proof`);
  }
}

/** Keep only BA session cookies; exactly one session_token required. */
function cookiePair(
  setCookie: string[],
  url: URL,
): { cookie: string; cookieAttrs: string } {
  const kept: SessionSetCookie[] = [];
  for (const sc of setCookie) {
    const entry = parseSessionSetCookie(sc, url, false);
    if (entry) kept.push(entry);
  }
  for (const k of kept) pinSessionCookieAttrs(k, url);
  const tokens = kept.filter((k) => /session_token$/.test(k.name));
  if (tokens.length !== 1) {
    throw new Error(
      `sign-in returned ${tokens.length} session_token cookies, want exactly 1`,
    );
  }
  // 43 F: duplicate session_data (or duplicate names generally)
  // makes the replayed Cookie header ambiguous.
  if (new Set(kept.map((k) => k.name)).size !== kept.length) {
    throw new Error('sign-in returned duplicate session cookies; refusing proof');
  }
  if (new Set(kept.map((k) => k.name.startsWith('__Secure-'))).size !== 1) {
    throw new Error('sign-in session cookies disagree on __Secure- prefix; refusing proof');
  }
  const cookieAttrs = kept
    .map((k) => `${k.name}[${k.attrs.join(';')}]`)
    .sort()
    .join(' ');
  return { cookie: kept.map((k) => k.pair).join('; '), cookieAttrs };
}

/**
 * 48 F: session cookies a counted response (get-session /
 * sign-out) sets must not diverge from what the harness replays.
 * BA's real shapes: get-session re-sets session_data (cache
 * refresh) and, on sliding refresh, session_token with the SAME
 * value; bare-null/sign-out clear via deleteSessionCookie. A
 * rotated token value, a short-lived/Path-scoped re-set, a live
 * dont_remember, a chunked/duplicate cache cookie, or a live
 * cookie set alongside bare-null/sign-out success means the
 * browser jar holds a session the proof never tracked — while
 * the replayed old cookie kept passing. Returns the live
 * entries; clearing entries are the caller's to judge.
 */
function countedSessionCookies(
  setCookie: string[],
  url: URL,
): SessionSetCookie[] {
  const entries: SessionSetCookie[] = [];
  for (const sc of setCookie) {
    const entry = parseSessionSetCookie(sc, url, true);
    if (entry) {
      if (!entry.clearing) pinSessionCookieAttrs(entry, url);
      entries.push(entry);
    }
  }
  // Real BA get-session re-sets session_data twice with the
  // identical pair (cache refresh + sliding refresh, observed
  // staging 2026-12-20); identical repeats are one cookie in a
  // browser jar. Differing duplicates stay refused.
  const deduped = entries.filter(
    (e, i) =>
      entries.findIndex(
        (o) =>
          o.name === e.name &&
          o.value === e.value &&
          o.clearing === e.clearing &&
          o.attrs.join(';') === e.attrs.join(';'),
      ) === i,
  );
  if (new Set(deduped.map((e) => e.name)).size !== deduped.length) {
    throw new Error(
      `counted response returned duplicate session cookies [${deduped.map((e) => e.name).join(',')}]; state kept`,
    );
  }
  return deduped;
}

async function health(fetchFn: FetchFn, url: URL): Promise<void> {
  const r = await call(fetchFn, url, '/health');
  // 52 F: health runs first in every phase; a cookie wipe here
  // drops the browser session before the counted responses run
  // while the replayed cookie keeps passing (51 F, header form).
  if (r.clearSiteDataCookies) {
    throw new Error(
      '/health sent Clear-Site-Data cookies header (browser jar wipe; the real /health sends none) — proxy/wrong service, refusing proof, state kept',
    );
  }
  // 51 F: /health was the one counted response whose Set-Cookie
  // went uninspected (48 F counted get-session/sign-out). The
  // real /health (src/server.ts) sets no cookie, and health runs
  // first in every phase — a live rotated token, a clearing
  // cookie, or a chunked/dont_remember/whitespace/folded session
  // segment here was silently dropped while the replayed old
  // cookie kept passing, so cleanup could PASS and delete state
  // with an untracked live (or browser-cleared) session in the
  // jar. Any session cookie on /health refuses proof; non-
  // session cookies and an emptied dont_remember stay ignored
  // (countedSessionCookies/parser rules, 46-50 F).
  const healthCookies = countedSessionCookies(r.setCookie, url);
  if (healthCookies.length > 0) {
    throw new Error(
      `/health set a session cookie (${healthCookies[0].name}); the real /health sets none — proxy/wrong service, refusing proof, state kept`,
    );
  }
  // 47 F: 46 F's JSON pin extended to /health — a proxy text page
  // embedding {"status":"ok","db":"ok"} is not the auth service.
  if (r.status === 200 && !r.isJson) {
    throw new Error('/health 200 with non-JSON content-type; wrong service/proxy');
  }
  if (r.status !== 200 || r.json?.status !== 'ok' || r.json?.db !== 'ok') {
    throw new Error(`/health status ${r.status} db=${String(r.json?.db)}, expected 200 ok/ok`);
  }
  // 56 F: {"status":"degraded","status":"ok",...} collapses to
  // the exact set under last-wins parse; sendJson never repeats
  // a key, so this is not the real /health either. 58 F: an
  // escaped "o\u006b" status is not sendJson output either.
  if (r.jsonTextIssue) {
    throw new Error(`/health body carries ${r.jsonTextIssue}; wrong service/proxy, state kept`);
  }
  // 55 F: src/server.ts sendJson(200, {status, db}) is the whole
  // body; an extra field (e.g. a smuggled adapter attestation a
  // proxy added) is not the real /health.
  if (!hasExactKeys(r.json, ['status', 'db'])) {
    throw new Error('/health body is not exactly {status,db}; wrong service/proxy, state kept');
  }
}

interface ResolvedSession {
  token: string;
  expiresAt: string;
  userId: string;
  email: string | null;
  /** 64 F: resolved session dates, for the mint-body cross check. */
  sessionDates: {
    createdAt?: unknown;
    updatedAt?: unknown;
    expiresAt: string;
  };
}

/**
 * DB-forced session read; null ONLY when unresolved in BA's exact
 * session-less shape: 200 + bare JSON `null` (43 F). A 401 (proxy/
 * WAF/auth wall), a 200 HTML maintenance/SPA page, or a 200 `{}`
 * used to count as unresolved too — each could fake tamper
 * rejection, already-dead cleanup (state deleted, session possibly
 * still live) and post-sign-out revocation. Those now throw and
 * state is kept.
 */
async function getSessionRaw(
  fetchFn: FetchFn,
  url: URL,
  cookie: string,
): Promise<ResolvedSession | null> {
  const r = await call(
    fetchFn,
    url,
    '/api/better-auth/get-session?disableCookieCache=true',
    { cookie },
  );
  // 52 F: resolved + cookie wipe = body proves a session the
  // browser just dropped (47 F clearing shape); bare-null +
  // wipe on the tamper control would clear the REAL cookie
  // origin-wide while the replay passes. Either way state kept.
  // (In revokeMinted this throw still triggers the fallback
  // sign-out attempt; revocation then stands unproven.)
  if (r.clearSiteDataCookies) {
    throw new Error(
      'get-session sent Clear-Site-Data cookies header (browser jar wipe); state kept',
    );
  }
  // 56 F: a duplicated session.token/user.id collapses to the
  // passing value under last-wins parse; BA's JSON.stringify
  // body never repeats a key, so neither resolution nor
  // unresolved may be read from it. (In revokeMinted this throw
  // still triggers the fallback sign-out attempt.) 58 F: an
  // escaped session.token spelling is not BA output either.
  if (r.jsonTextIssue) {
    throw new Error(`get-session body carries ${r.jsonTextIssue}; state kept`);
  }
  if (r.status === 200 && r.bareNull) {
    // 48 F: bare-null is BA's session-less shape ONLY together
    // with clearing cookies (deleteSessionCookie). A live
    // session cookie set alongside it leaves the browser holding
    // an untracked live session while cleanup deletes state as
    // already-dead.
    if (countedSessionCookies(r.setCookie, url).some((e) => !e.clearing)) {
      throw new Error(
        'get-session unresolved while setting a live session cookie; state kept',
      );
    }
    return null;
  }
  // 46 F: a 200 non-JSON body (proxy/maintenance page embedding
  // JSON-shaped text) is not BA resolving a session.
  if (r.status === 200 && !r.isJson) {
    throw new Error('get-session 200 with non-JSON content-type; state kept');
  }
  // 47 F: BA clears the session cookies (deleteSessionCookie:
  // empty value, Max-Age=0) only together with bare-null/401. A
  // 200 that resolves in the body while clearing the cookie is a
  // shape no browser keeps — the replay would prove a session
  // the browser dropped on this very response. 48 F: the live
  // re-sets BA does make (session_data cache refresh; same-value
  // session_token on sliding refresh) are the only ones allowed —
  // a rotated/short-lived/Path-scoped token, live dont_remember
  // or chunked/duplicate cache cookie diverges the browser jar
  // from the replayed cookie while the body still resolves.
  if (r.status === 200) {
    const entries = countedSessionCookies(r.setCookie, url);
    if (entries.some((e) => e.clearing)) {
      throw new Error(
        'get-session resolved while clearing the session cookie; state kept',
      );
    }
    const replayToken = cookie
      .split(';')
      .map((x) => x.trim())
      .find((pair) => /session_token=/.test(pair));
    for (const e of entries) {
      if (/session_token$/.test(e.name) && e.pair !== replayToken) {
        throw new Error(
          'get-session resolved while setting a different session_token cookie; state kept',
        );
      }
      if (
        replayToken &&
        e.name.startsWith('__Secure-') !==
          replayToken.startsWith('__Secure-')
      ) {
        throw new Error(
          'get-session session cookies disagree on __Secure- prefix; state kept',
        );
      }
    }
  }
  const token = r.json?.session?.token;
  const expiresAt = r.json?.session?.expiresAt;
  // 45 F: user.id and session.userId disagreeing is a malformed/
  // mixed response; silently preferring user.id could pin the
  // wrong identity into state or pass cleanup's identity check.
  if (
    r.json?.user?.id &&
    r.json?.session?.userId &&
    r.json.user.id !== r.json.session.userId
  ) {
    throw new Error(
      'get-session user.id != session.userId (mixed identity response); state kept',
    );
  }
  const userId = r.json?.user?.id ?? r.json?.session?.userId;
  // 46 F: field types pinned — a numeric token/userId/email used
  // to crash sha256/toLowerCase instead of failing closed cleanly.
  if (
    (token !== undefined && typeof token !== 'string') ||
    (userId !== undefined && typeof userId !== 'string') ||
    (r.json?.user?.email !== undefined &&
      r.json?.user?.email !== null &&
      typeof r.json.user.email !== 'string')
  ) {
    throw new Error('get-session field types malformed; state kept');
  }
  if (r.status !== 200 || !token || !expiresAt || !userId) {
    throw new Error(
      `get-session (disableCookieCache) status ${r.status}, session unresolved (only 200 bare-null counts as unresolved; state kept)`,
    );
  }
  const expMs = parseIsoStrict(expiresAt);
  if (!Number.isFinite(expMs)) throw new Error('get-session expiresAt unparseable');
  // 55 F: a resolving body is exactly {session, user} objects
  // (BA 1.7.30 session route; needsRefresh only under
  // deferSessionRefresh, which auth-options never sets). Checked
  // after the unresolved pin above so {} / {session:null,
  // user:null} keep the 43 F message; a body resolving via
  // session.userId with no user object, or carrying extras,
  // fails closed here instead of passing verify/cleanup.
  if (
    !hasExactKeys(r.json, ['session', 'user']) ||
    !r.json?.session || typeof r.json.session !== 'object' ||
    Array.isArray(r.json.session) ||
    !r.json?.user || typeof r.json.user !== 'object' ||
    Array.isArray(r.json.user)
  ) {
    throw new Error('get-session body is not exactly {session,user}; state kept');
  }
  // 60 F: inner keys too — a session.adapter / user.isAdmin
  // smuggle beside the exact top level is the 55 F fake one
  // level down (see SESSION_OUTPUT_KEYS).
  if (
    !hasOnlyKeys(r.json.session, SESSION_OUTPUT_KEYS) ||
    !hasOnlyKeys(r.json.user, USER_OUTPUT_KEYS)
  ) {
    throw new Error(
      'get-session session/user carries fields outside the BA output shape; state kept',
    );
  }
  // 61 F: inner values too — banned:"false" / createdAt:123
  // beside the exact keys is not the BA row shape either
  // (see SESSION_FIELD_TYPES); 62 F: date spelling canonical.
  if (
    !hasExactFieldTypes(r.json.session, SESSION_FIELD_TYPES) ||
    !hasExactFieldTypes(r.json.user, USER_FIELD_TYPES)
  ) {
    throw new Error(
      'get-session session/user carries field types outside the BA output shape; state kept',
    );
  }
  // 63 F: date order too — canonical dates ordering
  // impossibly (updatedAt before createdAt, createdAt after
  // expiresAt) are not a real row on either adapter (see
  // hasCoherentDateOrder). 64 F: cross-object too — a
  // session predating its own user is not a real pair
  // either (see hasCoherentCrossDateOrder). 65 F: lifetime
  // span too — expiring more than the 7d expiresIn after
  // its own updatedAt is not a real row either (see
  // hasCoherentSessionLifetime). 66 F: identity strings
  // too — an empty/whitespace-padded session/user/org/
  // impersonator id is not a real row either (see
  // hasExactIdentityStrings).
  if (
    !hasCoherentDateOrder(r.json.session, [
      'createdAt', 'updatedAt', 'expiresAt',
    ]) ||
    !hasCoherentDateOrder(r.json.user, ['createdAt', 'updatedAt']) ||
    !hasCoherentCrossDateOrder(r.json.session, r.json.user) ||
    !hasCoherentSessionLifetime(r.json.session) ||
    !hasExactIdentityStrings(r.json.session, r.json.user)
  ) {
    throw new Error(
      'get-session session/user carries incoherent date ordering outside the BA output shape; state kept',
    );
  }
  return {
    token,
    expiresAt: new Date(expMs).toISOString(),
    userId,
    email: r.json?.user?.email ?? null,
    sessionDates: {
      createdAt: (r.json.session as Record<string, unknown>).createdAt,
      updatedAt: (r.json.session as Record<string, unknown>).updatedAt,
      expiresAt,
    },
  };
}

async function getSession(
  fetchFn: FetchFn,
  url: URL,
  cookie: string,
): Promise<ResolvedSession> {
  const s = await getSessionRaw(fetchFn, url, cookie);
  if (!s) throw new Error('get-session (disableCookieCache): session unresolved');
  return s;
}

/** Negative control: a tampered session_token must never resolve. */
async function assertTamperedRejected(
  fetchFn: FetchFn,
  url: URL,
  cookie: string,
): Promise<void> {
  // 46 F: flip BOTH ends in separate controls. The signed value is
  // token.signature; flipping only the last char tests signature
  // rejection before any DB lookup, so an adapter that resolved
  // unknown tokens would still pass. The first-char flip tampers
  // the token part itself and must miss in the DB.
  const flip = (at: 'first' | 'last'): string =>
    cookie.replace(
      /(session_token=)([^;]+)/,
      (_m, prefix: string, value: string) => {
        if (value.length < 2) return prefix + value;
        const ch = at === 'first' ? value[0] : value[value.length - 1];
        const flipped = ch === 'A' ? 'B' : 'A';
        return at === 'first'
          ? prefix + flipped + value.slice(1)
          : prefix + value.slice(0, -1) + flipped;
      },
    );
  for (const at of ['first', 'last'] as const) {
    const tampered = flip(at);
    if (tampered === cookie) throw new Error('could not tamper cookie for negative control');
    const s = await getSessionRaw(fetchFn, url, tampered);
    if (s) {
      throw new Error(
        `tampered cookie (${at} char) resolved a session — preservation proof INVALID`,
      );
    }
  }
}

/** Sign out + prove bare-null revocation; throws, state kept by caller. */
async function signOutAndProveRevoked(
  fetchFn: FetchFn,
  url: URL,
  cookie: string,
  label: string,
): Promise<void> {
  const r = await call(fetchFn, url, '/api/better-auth/sign-out', {
    body: {},
    cookie,
  });
  // 56 F: {"success":false,"success":true} is success only
  // under last-wins parse; BA never repeats a key. 58 F: an
  // escaped "succ\u0065ss" key is not BA output either.
  if (r.jsonTextIssue) {
    throw new Error(
      `${label} sign-out body carries ${r.jsonTextIssue}; state kept for retry`,
    );
  }
  // 47 F: BA sign-out is 200 JSON {success:true}; a proxy 200
  // HTML/{success:false} must not ride on the bare-null check
  // alone (that check can pass for an already-dead session while
  // this sign-out never reached BA).
  if (r.status !== 200 || !r.isJson || r.json?.success !== true) {
    throw new Error(
      `${label} sign-out status ${r.status}${r.isJson ? '' : ' non-JSON'} success=${String(r.json?.success)}, expected 200 JSON success=true; state kept for retry`,
    );
  }
  // 55 F: BA signOutResponse is {success, url, redirect} with
  // url/redirect undefined — dropped by JSON.stringify — unless
  // a provider RP-logout URL exists. The harness sends no
  // callbackURL and the proof account has no provider account,
  // so the real body is exactly {success:true}; a url/redirect
  // beside it is a mixed/proxy response, not sign-out proof.
  if (!hasExactKeys(r.json, ['success'])) {
    throw new Error(
      `${label} sign-out body is not exactly {success:true}; state kept for retry`,
    );
  }
  // 48 F: sign-out success setting a LIVE session cookie (BA
  // only clears here) leaves an untracked live session in the
  // browser jar; the bare-null check below only proves the OLD
  // cookie dead.
  if (countedSessionCookies(r.setCookie, url).some((e) => !e.clearing)) {
    throw new Error(
      `${label} sign-out set a live session cookie; state kept for retry`,
    );
  }
  if (await getSessionRaw(fetchFn, url, cookie)) {
    throw new Error(`${label} session still resolves after sign-out — revocation FAILED, state kept`);
  }
}

/**
 * 44 F best-effort self-revocation of a just-minted session that
 * failed validation / state-write: without it every failed phase
 * left a live proof-account session nothing tracked (7d residue).
 * Returns true only when revocation is proven (bare-null).
 */
async function revokeMinted(
  fetchFn: FetchFn,
  url: URL,
  cookies: string[],
): Promise<boolean> {
  let proven = cookies.length > 0;
  for (const cookie of cookies) {
    try {
      // Already unresolved (bare-null) is proven dead without a
      // sign-out BA might reject for a session-less cookie.
      if (await getSessionRaw(fetchFn, url, cookie)) {
        await signOutAndProveRevoked(fetchFn, url, cookie, 'minted');
      }
    } catch {
      // 45 F: the pre-check itself can throw (e.g. mixed-identity
      // get-session) while the session is live — still attempt the
      // sign-out so the mint is killed server-side, even though
      // revocation then cannot be proven and the WARNING stands.
      proven = false;
      try {
        await call(fetchFn, url, '/api/better-auth/sign-out', {
          body: {},
          cookie,
        });
      } catch {
        // Best effort only; WARNING already tells the operator.
      }
    }
  }
  return proven;
}

const revokeNote = (proven: boolean): string =>
  proven
    ? '; minted session revoked (no live residue)'
    : '; WARNING minted session could NOT be proven revoked — revoke it via internal ops before re-running';

/** Distinct session_token pairs from raw Set-Cookie, for revocation. */
function revocableCookies(setCookie: string[]): string[] {
  const pairs = new Set<string>();
  for (const sc of setCookie) {
    // 50 F: scan every comma segment, not just the first cookie
    // in the line — a folded mint (`foo=bar; Path=/,
    // session_token=value`) is a live session too and must
    // self-revoke; classifying by the first segment orphaned it.
    // The whole-line pair stays a candidate too (47 F comma-in-
    // value mint revokes under its verbatim pair).
    for (const segment of [sc, ...sc.split(',')]) {
      const pair = segment.split(';')[0].trim();
      const eq = pair.indexOf('=');
      if (eq <= 0 || eq === pair.length - 1) continue;
      // 49 F: a whitespace-name mint (`session_token =value`) is a
      // live session a browser stores under the trimmed name; it
      // must self-revoke like a canonical mint, replayed in the
      // canonical pair form a browser would send. A bare name is
      // an empty-value clearing entry — nothing to revoke.
      const name = pair.slice(0, eq).trim();
      if (/session_token$/.test(name)) pairs.add(`${name}=${pair.slice(eq + 1)}`);
    }
  }
  return [...pairs];
}

async function signIn(
  fetchFn: FetchFn,
  url: URL,
  env: HarnessEnv,
  bootTs: string,
  nowMs: number,
): Promise<ProofState> {
  const email = env.AUTH_STAGING_PROOF_EMAIL?.trim();
  const password = env.AUTH_STAGING_PROOF_PASSWORD;
  if (!email || !email.includes('@') || !password) {
    throw new Error('AUTH_STAGING_PROOF_EMAIL/PASSWORD required (dedicated staging proof account)');
  }
  const r = await call(fetchFn, url, '/api/better-auth/sign-in/email', {
    body: { email, password },
  });
  if (r.status !== 200 || !r.isJson || r.clearSiteDataCookies || r.jsonTextIssue) {
    // 56 F: a mint body repeating token/user.id is the passing
    // session only under last-wins parse; BA never repeats a
    // key. 58 F: an escaped token spelling / \/ in a user
    // field is not BA's JSON.stringify output either. Same
    // self-revoke as the shapes below.
    // 52 F: a mint beside a cookie wipe — whether the browser
    // stores the new cookie or the wipe lands after it is not
    // pinned, and the real sign-in never sends the header.
    // Same self-revoke as a non-200/non-JSON mint below.
    // 46 F: a 200 non-JSON sign-in (proxy/maintenance page) can
    // still carry a minted cookie; same self-revoke as non-200.
    // 45 F: a non-200 sign-in can still carry a minted
    // session_token cookie (error after session creation, proxy
    // rewriting the status, redirect shape). 44 F self-revocation
    // only ran after a 200, so this orphaned a live session.
    const cookies = revocableCookies(r.setCookie);
    if (cookies.length === 0) {
      throw new Error(
        r.jsonTextIssue && r.status === 200 && r.isJson
          ? `sign-in body carries ${r.jsonTextIssue}; refusing proof`
          : r.clearSiteDataCookies && r.status === 200 && r.isJson
            ? 'sign-in sent Clear-Site-Data cookies header (browser jar wipe); refusing proof'
            : r.status === 200
              ? 'sign-in 200 with non-JSON content-type, expected BA JSON'
              : `sign-in status ${r.status}, expected 200`,
      );
    }
    const proven = await revokeMinted(fetchFn, url, cookies);
    throw new Error(
      r.jsonTextIssue && r.status === 200 && r.isJson
        ? `sign-in body carries ${r.jsonTextIssue}, but it carried a session cookie${revokeNote(proven)}`
        : r.clearSiteDataCookies && r.status === 200 && r.isJson
          ? `sign-in sent Clear-Site-Data cookies header (browser jar wipe), but it carried a session cookie${revokeNote(proven)}`
          : `sign-in status ${r.status}${r.isJson ? '' : ' non-JSON'}, expected 200 JSON, but it carried a session cookie${revokeNote(proven)}`,
    );
  }
  // 44 F: from here a session may exist server-side; any validation
  // failure must self-revoke it before propagating, or each failed
  // phase orphans a live session (duplicate-cookie / missing-Secure
  // / email-mismatch / expired-mint paths all used to).
  try {
    return await validateMint(
      fetchFn, url, bootTs, nowMs, email, r.setCookie, r.json,
    );
  } catch (err) {
    const cookies = revocableCookies(r.setCookie);
    if (cookies.length === 0) throw err; // e.g. 2FA redirect: no mint
    const proven = await revokeMinted(fetchFn, url, cookies);
    throw new Error(
      `${err instanceof Error ? err.message : 'sign-in validation failed'}${revokeNote(proven)}`,
    );
  }
}

async function validateMint(
  fetchFn: FetchFn,
  url: URL,
  bootTs: string,
  nowMs: number,
  email: string,
  setCookie: string[],
  body: SessionBody | null,
): Promise<ProofState> {
  const { cookie, cookieAttrs } = cookiePair(setCookie, url);
  const s = await getSession(fetchFn, url, cookie);
  // 54 F: the mint body must be BA's exact session JSON. 45 F
  // pinned the body token only when present, so a 200
  // application/json sign-in with an unparseable / null /
  // token-less body passed on cookie + get-session alone — as
  // did a body naming a different user (45 F mixed identity,
  // body side), redirect:true (the harness sends no callbackURL,
  // so BA 1.7.30 returns redirect:false and drops url), or the
  // two-factor intercept shape beside a live cookie (real 2FA
  // deletes the session before answering). Every other counted
  // response already requires its exact parsed shape; the mint
  // was the exception. User fields inside the BA output shape
  // (60 F) stay allowed; id/email must match the resolved
  // session.
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new Error('sign-in body is not the BA session JSON object; refusing proof');
  }
  // 55 F: exact top-level keys too — BA returns {redirect,
  // token, url, user} with url undefined (dropped) when no
  // callbackURL is sent, so a url/session/success extra beside
  // the exact fields is not the BA mint body.
  if (!hasExactKeys(body, ['redirect', 'token', 'user'])) {
    throw new Error('sign-in body is not exactly {redirect,token,user}; refusing proof');
  }
  if (body.twoFactorRedirect !== undefined || body.redirect !== false) {
    throw new Error('sign-in body is not the BA session shape (redirect/two-factor); refusing proof');
  }
  // 45 F: the sign-in body token and the cookie-resolved session
  // must be the same session; a mismatch means the response mixed
  // two sessions and state would pin the wrong one. 54 F: the
  // token is required, not optional-when-present.
  if (typeof body.token !== 'string' || body.token !== s.token) {
    throw new Error('sign-in body token does not match the cookie-resolved session token');
  }
  if (
    !body.user || typeof body.user !== 'object' ||
    body.user.id !== s.userId ||
    typeof body.user.email !== 'string' ||
    body.user.email.toLowerCase() !== email.toLowerCase()
  ) {
    throw new Error('sign-in body user does not match the cookie-resolved session user; refusing proof');
  }
  // 60 F: inner user keys too — an adapter/isAdmin/password
  // smuggle beside the matching id/email is not the BA mint
  // body (see USER_OUTPUT_KEYS).
  if (!hasOnlyKeys(body.user, USER_OUTPUT_KEYS)) {
    throw new Error(
      'sign-in body user carries fields outside the BA output shape; refusing proof',
    );
  }
  // 61 F: inner user values too — emailVerified:"true" /
  // platformRole:["superadmin"] beside the matching id/email
  // is not the BA mint body (see USER_FIELD_TYPES);
  // 62 F: date spelling canonical.
  if (!hasExactFieldTypes(body.user, USER_FIELD_TYPES)) {
    throw new Error(
      'sign-in body user carries field types outside the BA output shape; refusing proof',
    );
  }
  // 63 F: date order too — a mint user updated before it was
  // created is not a real row on either adapter (see
  // hasCoherentDateOrder); mint self-revokes via 44 F path.
  // 64 F: cross-object too — a mint user created after the
  // resolved session's own dates is not a real pair either
  // (see hasCoherentCrossDateOrder), even when the resolved
  // get-session user carried no createdAt to pin against.
  if (
    !hasCoherentDateOrder(body.user, ['createdAt', 'updatedAt']) ||
    !hasCoherentCrossDateOrder(s.sessionDates, body.user)
  ) {
    throw new Error(
      'sign-in body user carries incoherent date ordering outside the BA output shape; refusing proof',
    );
  }
  if (!s.email || s.email.toLowerCase() !== email.toLowerCase()) {
    throw new Error('sign-in session email does not match AUTH_STAGING_PROOF_EMAIL');
  }
  // 43 F: an already-expired mint (clock/config broken) used to
  // PASS baseline and write state its own parseState then refused
  // (mintedAt >= expiresAt) — sequence dead, session unrecorded.
  if (Date.parse(s.expiresAt) <= nowMs) {
    throw new Error(
      `sign-in minted an already-expired session (expiresAt ${s.expiresAt}); refusing proof, no state written`,
    );
  }
  // 44 F: expiry far beyond the 7d expiresIn config = clock/config
  // broken (or a different session policy than the one under proof).
  if (Date.parse(s.expiresAt) > nowMs + SESSION_EXPIRES_IN_MS + MINT_EXPIRY_MARGIN_MS) {
    throw new Error(
      `sign-in minted a session expiring ${s.expiresAt}, beyond the 7d session config window; refusing proof, no state written`,
    );
  }
  // 45 F: lower bound too — a fresh mint expiring well short of
  // 7d is a different session policy than the one under proof (or
  // a slid/adopted old session), and would die mid-sequence.
  if (Date.parse(s.expiresAt) < nowMs + SESSION_EXPIRES_IN_MS - MINT_EXPIRY_MARGIN_MS) {
    throw new Error(
      `sign-in minted a session expiring ${s.expiresAt}, short of the 7d session config window; refusing proof, no state written`,
    );
  }
  return {
    version: 2,
    host: url.host,
    phase: 'baseline-prisma',
    cookie,
    tokenSha256: sha256(s.token),
    userIdSha256: sha256(s.userId),
    expiresAt: s.expiresAt,
    mintedAt: new Date(nowMs).toISOString(),
    bootTs,
    cookieAttrs,
  };
}

function assertPreserved(state: ProofState, s: ResolvedSession): void {
  if (sha256(s.token) !== state.tokenSha256) {
    throw new Error('session token changed across flip/restart — preservation FAILED');
  }
  if (sha256(s.userId) !== state.userIdSha256) {
    throw new Error('session user changed across flip/restart — preservation FAILED');
  }
  // Exact expiry: phases must run inside the 1d updateAge window
  // (auth-options.ts); a slid expiry means re-run the sequence, not
  // a pass with a weaker assertion.
  if (s.expiresAt !== state.expiresAt) {
    throw new Error(
      `session expiry changed (${state.expiresAt} -> ${s.expiresAt}); if >1d elapsed (updateAge slide) re-run from baseline, else preservation FAILED`,
    );
  }
}

function assertStateFresh(state: ProofState, nowMs: number): void {
  if (Date.parse(state.mintedAt) - nowMs > MAX_CLOCK_SKEW_MS) {
    throw new Error('saved session mintedAt is in the future; state/clock wrong, re-run from baseline');
  }
  if (nowMs >= Date.parse(state.expiresAt)) {
    throw new Error('saved session already expired; re-run from baseline');
  }
  if (nowMs - Date.parse(state.mintedAt) >= UPDATE_AGE_MS) {
    throw new Error(
      'saved session older than 1d updateAge window; expiry may slide, re-run from baseline',
    );
  }
}

export async function runPhase(
  phase: Phase,
  env: HarnessEnv,
  fetchFn: FetchFn = fetch,
  io: {
    readState: () => ProofState;
    writeState: (s: ProofState) => void;
    deleteState: () => void;
    appendEvidence?: (r: EvidenceRecord) => void;
    /** 42 F: true if any state file (incl. symlink) already exists. */
    stateExists?: () => boolean;
    /** 42 F: validate state path before minting (no orphan mint). */
    checkStatePath?: () => void;
    /** 42 F: validate evidence path before minting. */
    checkEvidencePath?: () => void;
  },
  opts: { nowMs?: number } = {},
): Promise<string> {
  const nowMs = opts.nowMs ?? Date.now();
  const { url, bootTs, adapter } = validateEnvDetailed(env, phase, nowMs);
  // 42 F: fail on a bad state/evidence path BEFORE health/sign-in.
  // Previously a non-private state dir was only hit at writeState,
  // after sign-in had already minted a session nothing recorded.
  if (phase !== 'preflight') io.checkStatePath?.();
  io.checkEvidencePath?.();
  if (phase === 'baseline-prisma' && io.stateExists?.()) {
    // Never silently overwrite a live-cookie state mid-sequence:
    // the old session would be orphaned and the sequence corrupted.
    throw new Error(
      'state file already exists; refusing to overwrite it with a new baseline — run cleanup (or finish the sequence) first, never delete it manually while its session may be live',
    );
  }
  await health(fetchFn, url);
  const evidence = (
    state: ProofState | null,
    adapterAttested: 'prisma' | 'drizzle' | null,
  ): void => {
    try {
      io.appendEvidence?.({
        ts: new Date(nowMs).toISOString(),
        phase,
        host: url.host,
        adapterAttested,
        bootTs,
        tokenSha256: state?.tokenSha256 ?? null,
        expiresAt: state?.expiresAt ?? null,
        result: 'PASS',
      });
    } catch (err) {
      // State may already have advanced; a blind re-run would be
      // out-of-order (or, for baseline, now refused). Say so.
      throw new Error(
        `evidence append failed after ${phase} work succeeded (${err instanceof Error ? err.message : 'error'}); do NOT re-run this phase — state has advanced, fix the evidence path and file the PASS line manually`,
      );
    }
  };
  if (phase === 'preflight') {
    // Env + boot-line + health only: no sign-in, no state touched.
    // Run before baseline and after every flip/restart so a wrong
    // env/boot line fails before a session is minted or compared.
    evidence(null, adapter);
    return `PASS preflight host=${url.host} adapter=${adapter}(attested,boot=${bootTs}) health=ok closures=adapter-only state=untouched`;
  }
  if (phase === 'baseline-prisma') {
    const state = await signIn(fetchFn, url, env, bootTs!, nowMs);
    try {
      io.writeState(state);
    } catch (err) {
      // 44 F: an unrecorded mint is live residue; revoke it.
      const proven = await revokeMinted(fetchFn, url, [state.cookie]);
      throw new Error(
        `state write failed after baseline mint (${err instanceof Error ? err.message : 'error'})${revokeNote(proven)}`,
      );
    }
    evidence(state, adapter);
    return `PASS baseline-prisma host=${url.host} adapter=prisma(attested,boot=${bootTs}) tokenSha256=${state.tokenSha256.slice(0, 12)} expiresAt=${state.expiresAt}`;
  }
  const state = parseState(io.readState());
  if (state.host !== url.host) {
    throw new Error('state file host mismatch — re-run baseline on this host');
  }
  if (phase === 'cleanup') {
    const before = await getSessionRaw(fetchFn, url, state.cookie);
    if (!before) {
      io.deleteState();
      evidence(state, null);
      return `PASS cleanup host=${url.host} session already unresolved (expired/revoked), state deleted`;
    }
    // 42 F: the resolving session must be the recorded one. A
    // cookie resolving to a different token/user means the state
    // was corrupted or swapped; signing it out would revoke a
    // session this proof never minted and still print PASS.
    // Expiry is not pinned here (a >1d-delayed cleanup may have
    // slid); token + user identity is.
    if (
      sha256(before.token) !== state.tokenSha256 ||
      sha256(before.userId) !== state.userIdSha256
    ) {
      throw new Error(
        'cleanup session identity does not match state (token/user changed); refusing sign-out, state kept for investigation',
      );
    }
    await signOutAndProveRevoked(fetchFn, url, state.cookie, 'cleanup');
    io.deleteState();
    evidence(state, null);
    return `PASS cleanup host=${url.host} session signed out + revocation verified, state deleted`;
  }
  const wantPrev = phase === 'verify-drizzle' ? 'baseline-prisma' : 'verify-drizzle';
  if (state.phase !== wantPrev) {
    throw new Error(`state phase=${state.phase}, expected ${wantPrev}; phases out of order`);
  }
  if (Date.parse(bootTs!) <= Date.parse(state.bootTs)) {
    throw new Error(
      `boot ts ${bootTs} not after previous phase boot ts ${state.bootTs}; restart auth after the flip and paste the NEW boot line`,
    );
  }
  assertStateFresh(state, nowMs);
  // The preservation assertion FIRST, with the pre-flip cookie.
  const s = await getSession(fetchFn, url, state.cookie);
  assertPreserved(state, s);
  await assertTamperedRejected(fetchFn, url, state.cookie);
  if (phase === 'verify-rollback') {
    io.writeState({ ...state, phase, bootTs: bootTs! });
    evidence(state, adapter);
    return `PASS verify-rollback host=${url.host} adapter=prisma(attested,boot=${bootTs}) tokenSha256=${state.tokenSha256.slice(0, 12)} expiresAt=${state.expiresAt} tampered=rejected (Drizzle-minted session survived rollback)`;
  }
  // 44 F: preservation + tamper proven — now revoke the Prisma-
  // minted baseline session UNDER Drizzle (cross-adapter revocation
  // proof) before state is overwritten. Previously it stayed live
  // for its full 7d, tracked by nothing: cleanup only ever signed
  // out the fresh mint. If this throws, state still records the
  // baseline session and verify-drizzle is retryable as-is.
  await signOutAndProveRevoked(
    fetchFn, url, state.cookie, 'baseline (under drizzle)',
  );
  // verify-drizzle: mint the Drizzle-side session rollback must keep.
  // From here the baseline session is dead: a failure leaves state
  // pointing at it, so the operator clears it via cleanup
  // (already-dead) and re-runs from baseline after rollback.
  const deadBaselineNote =
    '; baseline session already revoked — run cleanup to clear state, then re-run from baseline after rollback/root-cause';
  let fresh: ProofState;
  try {
    fresh = await signIn(fetchFn, url, env, bootTs!, nowMs);
  } catch (err) {
    throw new Error(
      `${err instanceof Error ? err.message : 'fresh sign-in failed'}${deadBaselineNote}`,
    );
  }
  try {
    if (fresh.tokenSha256 === state.tokenSha256) {
      throw new Error('fresh sign-in reused the baseline token — cannot prove rollback direction');
    }
    if (fresh.userIdSha256 !== state.userIdSha256) {
      throw new Error('fresh sign-in user differs from baseline user');
    }
    if (fresh.cookieAttrs !== state.cookieAttrs) {
      throw new Error(
        `cookie attributes changed across adapter flip (${state.cookieAttrs} -> ${fresh.cookieAttrs}); preservation proof FAILED`,
      );
    }
    io.writeState({ ...fresh, phase });
  } catch (err) {
    const proven = await revokeMinted(fetchFn, url, [fresh.cookie]);
    throw new Error(
      `${err instanceof Error ? err.message : 'verify-drizzle failed'}${revokeNote(proven)}${deadBaselineNote}`,
    );
  }
  evidence(fresh, adapter);
  return `PASS verify-drizzle host=${url.host} adapter=drizzle(attested,boot=${bootTs}) preservedTokenSha256=${state.tokenSha256.slice(0, 12)} expiresAt=${state.expiresAt} newTokenSha256=${fresh.tokenSha256.slice(0, 12)} tampered=rejected baselineSessionRevokedUnderDrizzle=true`;
}

/** 42 F: parent must be fully private (0700), not merely unwritable. */
function assertPrivateParent(filePath: string, label: string): void {
  const dir = statSync(dirname(filePath));
  if (!dir.isDirectory()) throw new Error(`${label} parent is not a directory`);
  if ((dir.mode & 0o077) !== 0) {
    throw new Error(
      `${label} parent directory is not private (mode ${(dir.mode & 0o777).toString(8)}); chmod 700 it — it holds the live-cookie state / proof evidence`,
    );
  }
}

function assertNotSymlink(filePath: string, label: string): boolean {
  try {
    if (lstatSync(filePath).isSymbolicLink()) {
      throw new Error(`${label} path is a symlink; refusing to use it`);
    }
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
}

/** Pre-mint check: state path usable (private dir, no symlink). */
export function checkStatePath(statePath: string): void {
  assertPrivateParent(statePath, 'state');
  // 47 F: a directory/FIFO at the path used to surface as a raw
  // EISDIR at read/write, possibly after a mint.
  if (assertNotSymlink(statePath, 'state') && !statSync(statePath).isFile()) {
    throw new Error('state path is not a regular file; refusing to use it');
  }
}

/** Any state entry at all, including a dangling symlink. */
export function stateFileExists(statePath: string): boolean {
  try {
    lstatSync(statePath);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
}

/** Atomic 0600 state write; refuses a symlinked state path. */
export function writeStateFile(statePath: string, s: ProofState): void {
  checkStatePath(statePath);
  const tmp = join(
    dirname(statePath),
    `.p39e-state-${randomBytes(6).toString('hex')}.tmp`,
  );
  try {
    writeFileSync(tmp, JSON.stringify(s), { mode: 0o600, flag: 'wx' });
    chmodSync(tmp, 0o600);
    renameSync(tmp, statePath);
    chmodSync(statePath, 0o600);
  } catch (err) {
    // 43 F: a failed write must not leave the live cookie behind
    // in a tmp residue file nothing tracks or cleans up.
    rmSync(tmp, { force: true });
    throw err;
  }
}

/**
 * Append one redacted evidence record as JSONL (0600, symlink
 * refused). Evidence is the fileable proof packet; it never carries
 * cookie/password/email, only hashes + attested adapter + boot ts.
 */
/**
 * Pre-mint check: evidence path appendable (private dir, no
 * symlink, existing file already 0600 — a group/world-readable
 * evidence file is refused, not silently chmodded after append).
 * Creates the empty 0600 file so writability is proven up front.
 */
/**
 * 59 F: exact EvidenceRecord shape, the one operator-side JSON
 * artifact whose fields were never pinned (boot line 45 F,
 * state 44/47 F, counted bodies 55 F). Prior evidence lines
 * were only JSON-parsed + dup/escape-scanned (47/57/58 F), so
 * {"result":"PASS"}, {"result":"FAIL"}, 123, null, [] or a
 * record smuggling a cookie/email field all passed as harness
 * JSONL and the next phase appended its PASS into that packet
 * — the filed proof then contains lines no harness phase ever
 * wrote, indistinguishable in shape from real ones. The only
 * writer is evidence() in runPhase via appendEvidenceFile, so
 * the shape is exact: 8 keys, canonical ts, PASS only (a FAIL
 * line is never harness-written), and the phase cross-fields
 * evidence() constructs — preflight attests adapter+boot with
 * no session, baseline/verify pin adapter per phase with
 * token+expiry, cleanup attests neither adapter nor boot.
 */
function isEvidenceRecord(value: unknown): boolean {
  if (
    !hasExactKeys(value, [
      'ts', 'phase', 'host', 'adapterAttested',
      'bootTs', 'tokenSha256', 'expiresAt', 'result',
    ])
  ) {
    return false;
  }
  const r = value as EvidenceRecord;
  if (!isCanonicalIso(r.ts) || r.result !== 'PASS') return false;
  if (!PHASES.includes(r.phase)) return false;
  // url.host shape (hostname[:port] or [IPv6][:port]).
  if (
    typeof r.host !== 'string' ||
    !/^(\[[0-9A-Fa-f:]+\]|[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?)(?::\d{1,5})?$/.test(r.host)
  ) {
    return false;
  }
  if (
    r.adapterAttested !== null &&
    r.adapterAttested !== 'prisma' &&
    r.adapterAttested !== 'drizzle'
  ) {
    return false;
  }
  if (r.bootTs !== null && !isCanonicalIso(r.bootTs)) return false;
  if (r.tokenSha256 !== null && !/^[0-9a-f]{64}$/.test(r.tokenSha256)) {
    return false;
  }
  if (r.expiresAt !== null && !isCanonicalIso(r.expiresAt)) return false;
  const attested = r.adapterAttested !== null && r.bootTs !== null;
  const session = r.tokenSha256 !== null && r.expiresAt !== null;
  switch (r.phase) {
    case 'preflight':
      return attested && r.tokenSha256 === null && r.expiresAt === null;
    case 'baseline-prisma':
    case 'verify-rollback':
      return r.adapterAttested === 'prisma' && attested && session;
    case 'verify-drizzle':
      return r.adapterAttested === 'drizzle' && attested && session;
    case 'cleanup':
      return r.adapterAttested === null && r.bootTs === null && session;
  }
}

export function checkEvidencePath(evidencePath: string): void {
  assertPrivateParent(evidencePath, 'evidence');
  if (assertNotSymlink(evidencePath, 'evidence')) {
    if (!statSync(evidencePath).isFile()) {
      throw new Error('evidence path is not a regular file; refusing to use it');
    }
    const mode = statSync(evidencePath).mode & 0o777;
    if ((mode & 0o077) !== 0) {
      throw new Error(
        `evidence file mode ${mode.toString(8)} is group/world-accessible; chmod 600 it or start a fresh evidence file`,
      );
    }
    // 47 F: appending to a file that is not newline-terminated
    // JSONL merges the PASS record into the last line and
    // corrupts the evidence packet — discoverable pre-mint, so
    // refuse here instead of after the phase has advanced.
    const existing = readFileSync(evidencePath, 'utf8');
    if (existing !== '') {
      if (!existing.endsWith('\n')) {
        throw new Error(
          'evidence file does not end with a newline (not harness JSONL); start a fresh evidence file',
        );
      }
      for (const line of existing.slice(0, -1).split('\n')) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          throw new Error(
            'evidence file contains a non-JSON line (not harness JSONL); start a fresh evidence file',
          );
        }
        // 57 F: "result":"FAIL","result":"PASS" files as PASS
        // under last-wins parse (56 F, evidence side);
        // appendEvidenceFile is JSON.stringify, never a repeat.
        // 58 F: an escaped "P\u0041SS" result is not harness
        // JSONL either.
        const issue = jsonTextIssue(line);
        if (issue) {
          throw new Error(
            `evidence file contains a line with ${issue} (not harness JSONL); start a fresh evidence file`,
          );
        }
        // 59 F: parseable + canonical is not enough — the line
        // must be exactly the record shape evidence() writes,
        // or a hand-filed {"result":"PASS"}/FAIL/scalar/smuggled-
        // field line rides in the packet as harness proof.
        if (!isEvidenceRecord(parsed)) {
          throw new Error(
            'evidence file contains a line that is not a harness evidence record (not harness JSONL); start a fresh evidence file',
          );
        }
      }
    }
  }
  closeSync(openSync(evidencePath, 'a', 0o600));
  chmodSync(evidencePath, 0o600);
}

export function appendEvidenceFile(
  evidencePath: string,
  r: EvidenceRecord,
): void {
  checkEvidencePath(evidencePath);
  // 59 F: never write a record the next phase's checkEvidencePath
  // would refuse — that would corrupt the packet mid-sequence.
  if (!isEvidenceRecord(r)) {
    throw new Error('evidence record is not the harness evidence shape; refusing to append');
  }
  appendFileSync(evidencePath, `${JSON.stringify(r)}\n`, { mode: 0o600 });
  chmodSync(evidencePath, 0o600);
}

export function readStateFile(statePath: string): ProofState {
  // 42 F: 0600 was write-only; a state file later chmodded open
  // (live cookie inside) must fail closed on read too.
  checkStatePath(statePath);
  const mode = statSync(statePath).mode & 0o777;
  if ((mode & 0o077) !== 0) {
    throw new Error(
      `state file mode ${mode.toString(8)} is group/world-accessible (live cookie inside); chmod 600 it before continuing`,
    );
  }
  const text = readFileSync(statePath, 'utf8');
  const parsed = JSON.parse(text) as unknown;
  // 57 F: a repeated phase/cookie key collapses last-wins to
  // the exact 44 F key set before parseState sees it (56 F,
  // state side); writeStateFile is JSON.stringify and never
  // repeats a key, so this state was hand-edited/corrupted.
  // 58 F: an escaped phase spelling is not harness-written
  // either.
  const issue = jsonTextIssue(text);
  if (issue) {
    throw new Error(`state file carries ${issue}; re-run baseline`);
  }
  return parseState(parsed);
}

/** 44 F: evidence appended into the state file (or vice versa)
 *  corrupts both; refuse identical paths (incl. same inode). */
export function assertDistinctPaths(statePath: string, evidencePath: string): void {
  if (resolve(statePath) === resolve(evidencePath)) {
    throw new Error('AUTH_STAGING_PROOF_STATE and AUTH_STAGING_PROOF_EVIDENCE must be different files');
  }
  try {
    const a = statSync(statePath);
    const b = statSync(evidencePath);
    if (a.dev === b.dev && a.ino === b.ino) {
      throw new Error('AUTH_STAGING_PROOF_STATE and AUTH_STAGING_PROOF_EVIDENCE must be different files');
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
}

async function main(): Promise<void> {
  const phase = process.argv[2] as Phase | undefined;
  if (!phase || !PHASES.includes(phase)) {
    throw new Error(`usage: staging-session-preservation <${PHASES.join('|')}>`);
  }
  const statePath = process.env.AUTH_STAGING_PROOF_STATE;
  if (phase !== 'preflight' && !statePath) {
    throw new Error('AUTH_STAGING_PROOF_STATE is required (0600 state file path)');
  }
  const evidencePath = process.env.AUTH_STAGING_PROOF_EVIDENCE;
  if (statePath && evidencePath) assertDistinctPaths(statePath, evidencePath);
  const out = await runPhase(phase, process.env, fetch, {
    readState: () => readStateFile(statePath!),
    writeState: (s) => writeStateFile(statePath!, s),
    deleteState: () => rmSync(statePath!, { force: true }),
    stateExists: () => stateFileExists(statePath!),
    checkStatePath: () => checkStatePath(statePath!),
    checkEvidencePath: evidencePath
      ? () => checkEvidencePath(evidencePath)
      : undefined,
    appendEvidence: evidencePath
      ? (r) => appendEvidenceFile(evidencePath, r)
      : undefined,
  });
  console.log(out);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err: unknown) => {
    console.error(`FAIL ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
}
