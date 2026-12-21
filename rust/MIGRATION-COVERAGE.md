# Store Migration (Single ↔ Multi) — Rust coverage (Batch 5 lane C)

Node evidence: main `69d487c`, `apps/backend/src/tenant-migration/`
(protocol/package/data/service/controller/data-plane + 2 spec files),
`docs/store-migration.md`, SPEC `~/workspace/ecomate-migration-protocol/SPEC.md`
v1.0-draft. State on main: data plane built, staging E2E unproven,
auth identity transfer not built, package in-memory phase-1 format.
Rust lane scope: pure domain core only (`crates/ecomate-domain/src/migration/`),
no push, no API/IO legs.

## Implemented (pure, golden-tested)

- Types (`model.rs`): Direction/Mode/Transport/SourceKind, Phase
  (12 Node strings, serde-exact), Manifest (+ unknown-field
  preservation for digest parity), PackageHeader, ChunkPlanEntry,
  BundleSegment, DeltaEntry/DeltaChange, RedirectEntry,
  ReconnectItem; constants protocol 1, feature `store_migration`,
  chunk 8 MiB, validity [1,6,12,24,72] default 12, magic/version,
  passphrase min 12, EXCLUDE_TABLES (5).
- Link lifecycle (`rules.rs`): issue token from caller entropy
  (`ecomig_` + base64url 32B, sha256-only storage), parse regex
  parity, constant-time hash match, validity/expiry/extend
  (forward-only), claim decision in Node order with Node messages
  (revoked → expired `<=` → already used).
- Chunk plan/resume: planChunks, missingChunks, chunkCount,
  missingChunkIndexes, upload-complete rule, chunk range check.
- Checksum/signature verification core: sha256 hex, canonical JSON
  (sorted keys), manifest digest + constant-time verify, signed
  payload construction, HMAC-SHA256 chunk sign/verify constant-time,
  package header parse with every pre-decrypt Node check (header
  JSON, magic/version, manifest digest, ciphertext sha256),
  passphrase length gate.
- Bundle codec: encode/decode `[u32be header_len][u64be body_len]
  [header JSON][body]`, Node rejection rules (truncated, header
  length 1..=65536, kind/name validation).
- COPY tenant rewrite (line + body, row count, secrets preserved),
  delta key + collapse (latest wins, first-seen order, tombstone),
  merge slug `-2/-3`, redirect map (normalize, dedupe, conflict +
  loop rejection, sorted), default reconnect checklist (8 items,
  Node-exact), excluded-table check.
- Phase state machine: transitions derived from Node writes on main
  (create→link_issued→claimed→full_copy⇄verifying→completed,
  delta→cutover→completed, revoke only pre-claim, failed,
  rolled_back incl. manual from completed, same-phase progress
  rewrites). Node has NO transition guard (setPhase writes any
  phase); Rust enforces it at the API layer (409
  MIG_E_SESSION_STATE per SPEC §16).

## Routes — 0 ported, 16 inventoried (all superadmin + feature gate)

`GET/POST /tenant-migration`, `POST links/:id/extend`,
`POST links/:id/revoke`, `POST claim`, `POST :id/export`,
`GET :id/package/chunks/:index`, `POST :id/upload/chunks`,
`GET :id/upload`, `POST :id/import`, `POST :id/rollback`,
`POST :id/delta/start|stop|fetch|apply`, `POST :id/cutover`.
API layer (`crates/ecomate-api/src/migration/`) is a later slice;
guard chain (RequiresFeature `store_migration` + Roles superadmin)
is middleware-owned seam, step-up auth per SPEC §2.3 not in Node yet.

## Remaining / unknowns (honest)

1. Crypto primitives not ported: AES-256-GCM encrypt/decrypt,
   scrypt KDF (N=16384 r=8 p=1, 32B), Ed25519 sign/verify
   (SPKI DER public key). No such deps in workspace yet — adding
   `aes-gcm`/`scrypt`/`ed25519-dalek` is a dependency decision for
   the coordinator (exact pins + deny.toml license check). Domain
   provides signed-payload bytes + all checksum gates so the edge
   only adds primitives. SPEC §6 frame-streaming format
   (ECOMIG01, per-frame GCM, Argon2id) is NOT what Node ships;
   Node phase-1 header-line format ported as-is.
2. IO legs: job/link/chunk/change-log SQL (TenantMigrationJob/
   Link/Chunk/ChangeLog, RLS), catalog derivation from pg_catalog,
   COPY streaming, staging-table apply (replace delete+insert,
   merge PK-conflict DO NOTHING), count verification, snapshot
   build/store, auto/manual rollback apply, delta trigger install
   (DDL rights fail-closed), storage keys, audit rows.
3. Merge entity rules beyond slug (SPEC §11.2 customer/staff/order/
   coupon/settings) — Node apply does PK-conflict only; slug/customer
   dedupe listed not-yet in docs/store-migration.md. Rust must not
   invent ahead of Node/single-side agreement.
4. Auth identity/password-hash transfer: not built on Node
   (platform-global tables); dedicated packet both sides owed.
5. Divergences flagged, not replicated silently:
   - Node extend has no SPEC 7-day total cap; ported as-is.
   - `cutover`/`expired` phases declared but never written on main.
   - Canonical JSON: key sort byte order vs JS UTF-16 (same for
     ASCII protocol keys); float rendering may differ (manifest
     numbers are integers); string escaping serde vs JSON.stringify
     (control chars/quote/backslash same; U+2028/2029 unescaped
     both).
   - COPY body invalid UTF-8: Node lossy-decodes, Rust fails closed.
   - Passphrase length: Unicode scalars vs Node UTF-16 units.
   - Redirect sort byte order vs localeCompare (same for ASCII).
   - HMAC verify: malformed hex fails closed (Node truncates).
6. No live DB/storage proof; SQL shapes unverified against DDL
   (job/link column names taken from service queries).
7. Single-side (EcoMate-Web) counterpart not inspected in this
   lane; protocol parity assumed from shared SPEC + Node code.
