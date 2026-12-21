# Better Auth 1.7.30 — Pinned Wire/Storage Formats (Batch 6 spike)

Evidence: real published dist, `npm pack` 2026-12-22 —
`better-auth@1.7.30`, `@better-auth/core@1.7.30`,
`@better-auth/utils@0.5.2`, `better-call@1.4.6` (signed cookies live
there). Golden vectors computed independently in Python
(`proof/vectors.py` → `proof/vectors.json`) and cross-verified against
the real Node packages (`proof/verify.mjs`: **10/10 PASS**). Rust
verify functions + same vectors as tests:
`rust/crates/ecomate-auth/src/formats/`. Test secret for all vectors:
`test-secret-for-golden-vectors-only` (synthetic, never a real secret).

## 1. Password scrypt — PINNED

`@better-auth/utils/password.node`: N=16384, r=16, p=1, dkLen=64,
maxmem=128·N·r·2. Salt = 16 random bytes hex-encoded (32 chars); the
**hex string's UTF-8 bytes are the scrypt salt** (not decoded bytes) —
the subtlety AUTH-DESIGN §9.1 flagged. Password NFKC-normalized.
Stored: `{saltHex}:{keyHex}` (key 128 hex chars). Verify: split first
`:`, missing part throws `Invalid password hash`, hex-string
constant-time compare, length mismatch = false.
Vector: `correct horse battery staple` →
`0123456789abcdeffedcba9876543210:bb68a5c8…e8264ae` (full in
vectors.json). NFKC vector: fullwidth `ｐａｓｓｗｏｒｄ１２３` ≡
`password123`.
Password length bounds: min 8, max 128, JS `.length` = UTF-16 code
units (`context/create-context` defaults; EcoMate does not override
per AUTH-DESIGN §3).
bcrypt `$2*` legacy: EcoMate-side dispatch, unchanged.

## 2. IDs + session token — PINNED

`generateId(size=32)`: alphabet `a-zA-Z0-9` (62), rejection sampling.
Session token = `generateId(32)`, stored plaintext in `session.token`.
Reset token = `generateId(24)`. `generateRandomString(n)` (TOTP
secret, 2FA/trust identifiers, backup codes with explicit alphabets):
base alphabet `a-z0-9A-Z-_` (64).

## 3. Signed cookie — PINNED (better-call 1.4.6 `crypto`)

Wire: `encodeURIComponent(value + "." + base64std(HMAC-SHA256(
secretUTF8, valueUTF8)))`. Verify: percent-decode, split last `.`,
base64-decode signature, WebCrypto verify. Applies to
`better-auth.session_token`, `dont_remember`, `two_factor`,
`trust_device` cookies.
Vector: value `AbC123xYz09tokenValue32charsXX` → signature
`JulY6BnNcKz+0ALsEgHPmS/xHIGSLegkC81EXyHMOr8=`.

## 4. cookieCache `compact` — PINNED

Cookie `better-auth.session_data` (chunked `name.0`, `name.1`, … when
oversized): `base64url_nopad(JSON{session: sessionData, expiresAt,
signature})`, sessionData = `{session, user, updatedAt, version}`
(insertion order matters), `signature = base64url_nopad(HMAC-SHA256(
secret, JSON{...sessionData, expiresAt}))`, expiresAt = ms epoch.
Version default `"1"`. **Rust verify must re-serialize parsed JSON in
original key order** — parse preserving order, never a sorted map.
Vector in vectors.json (`cookie_cache_compact`).

## 5. Symmetric encryption — PINNED

XChaCha20-Poly1305; key = SHA-256(secret UTF-8); 24-byte random nonce
prepended (noble `managedNonce`); stored lowercase hex. Key rotation
(`BETTER_AUTH_SECRETS="2:…,1:…"` or `options.secrets`): stored
`$ba$<version>$<hex>`, decrypt by version, bare hex falls back to
legacy `BETTER_AUTH_SECRET`. Single-secret config (EcoMate today per
AUTH-DESIGN): bare hex. **Coordinator: confirm EcoMate does not set
BETTER_AUTH_SECRETS before relying on bare-hex-only reads; Rust code
handles both.**
Fixed-nonce vector: plaintext `123456` → hex
`000102…1617b5e34574a988e958c83d53928bbc23894a48052a2860`.
Used for: email OTP if `storeOTP:"encrypted"`, twoFactor secret
(always), backup codes if `storeBackupCodes:"encrypted"`, OAuth
tokens if encrypted (config-dependent, §8).

## 6. Verification identifiers/values — PINNED

| Flow | Identifier | Value |
|---|---|---|
| Email OTP | `{sign-in\|email-verification\|forget-password}-otp-{email}` | `{storedOtp}:{attempts}` |
| Phone OTP | `phone-number-otp-{phone}` | `{code}:{attempts}` **plaintext** |
| Phone reset | `phone-number-reset-{phone}` | (reset flow) |
| Email reset | `reset-password:{generateId(24)}` | user id |
| 2FA challenge | `2fa-{generateRandomString(20)}` | user id |
| 2FA attempts | `2fa-attempts-{challengeId}` | decimal count string |
| Trust device | `trust-device-{generateRandomString(32)}` | user id, exp +2592000 s |

Email OTP storedOtp by `storeOTP`: default `"plain"`; `"encrypted"` =
§5 hex; `"hashed"` = `base64url_nopad(SHA-256(otp))` (vector:
`123456` → `jZae727K08KaOmKSgOaGzww_XVqGr_PKEgIMkjrcbJI`).
**EcoMate config value must be confirmed from auth-options** (design
said encrypted; BA default is plain — do not assume).
OTP generation: digits only, length 6 default; attempts default
allowed 3 (EcoMate sets 5 per design); value split at **last** `:`.
Phone OTP in 1.7.30 has **no encryption option — plaintext at rest**
(answers AUTH-DESIGN §9.9). Consume semantics: row consumed
atomically, wrong code writes back attempts+1, budget exhausted = row
gone.

## 7. TOTP / backup codes / trust device — PINNED

- Secret: `generateRandomString(32)` (alphabet §2), stored
  symmetric-encrypted (§5). HMAC-SHA1 key = secret string UTF-8
  **directly, not base32**; imported secrets stored decrypted-form
  `base32:<secret>` are base32-decoded (uppercased) first.
- 6 digits, 30 s, verify window ±1, all candidates compared (no
  early exit). otpauth URL: `otpauth://totp/{issuer}:{account}?
  secret={rawSecret}&issuer={issuer}&digits=6&period=30`
  (algorithm param only when not SHA1).
- Vectors: secret `aB3dEf7hIJKlMnOpQrStUvWxYz012345`, counter 0 →
  `685227`, counter 59729600 → `323055`.
- Backup codes: 10 codes × 10 chars `a-z0-9A-Z`, displayed/stored
  `xxxxx-xxxxx`; stored as JSON array string, symmetric-encrypted
  iff `storeBackupCodes:"encrypted"` (default plain JSON — confirm
  EcoMate config). Single-use = remove from array, re-encode.
- Trust device: cookie inner value `{token}!{trustIdentifier}`,
  token = `base64url_nopad(HMAC-SHA256(secret,
  "{userId}!{trustIdentifier}"))`, then signed-cookie wrapped (§3).
  Rotated on every trusted sign-in (old identifier row deleted).
  Vector in vectors.json.
- two_factor cookie: signed cookie carrying the challenge identifier
  (§6), maxAge 600 s default.

## 8. NOT pinned by this spike (honest remainder)

1. EcoMate config choices that select among pinned variants:
   email-OTP `storeOTP`, `storeBackupCodes`, `BETTER_AUTH_SECRETS`
   presence, OAuth token encryption — read from auth-options at
   implementation; formats for every variant are pinned above.
2. OAuth state/PKCE cookie payloads + callback error redirects
   (AUTH-DESIGN §9.7) — not extracted.
3. Rate-limit storage + 429 shape, origin-check failure shape, error
   code catalogue (§9.8) — not extracted.
4. get-session response shape with/without cache + sliding-refresh
   write conditions (§9.3, behavior not format) — corpus at staging.
5. Email-verification token identifier (link flow) — not extracted;
   reset + OTP identifiers above are pinned.
6. Impersonation/social handoff (EcoMate code, §9.10) — corpus item.

## Rust implementation

`crates/ecomate-auth/src/formats/{mod,password,cookie,symmetric,
totp,identifiers,errors,tests}.rs` — verify-side functions with the
golden vectors as tests. New workspace pins: `scrypt =0.12.0`,
`chacha20poly1305 =0.11.0`, `unicode-normalization =0.1.26`,
`sha1 =0.11.0` (deny/audit check owed at integration). Encrypt/hash
issuance side lands with the auth service proper (needs RNG +
blocking-pool policy per AUTH-DESIGN §3).
