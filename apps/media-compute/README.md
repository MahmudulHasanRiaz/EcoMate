# media-compute — Rust pure compute core for the EcoMate media pipeline

Round 6 of the optimisation programme (audit:
`sync-media-storage-upload-audit.md` Chunk B/D). Pure Rust port of the
media pipeline's **non-codec** compute. No DB, no storage I/O, no Nest
wiring: plain inputs in, plain results out, callable from Node through
the napi-rs binding (feature-gated) behind `MEDIA_COMPUTE_RUST=1` with
the JS implementations as the always-available fallback.

## What is ported (TS source → Rust module)

| TS source | Rust module | Functions |
|---|---|---|
| `common/utils/file-validation.ts` + `media.service.ts` `sha256()` | `src/ingest.rs` | `magic_bytes_valid` (full rule table), `sha256_hex`, `fingerprint`, `fingerprint_batch` (rayon + in-batch dedup grouping) |
| `storage/storage-keys.ts` sign/verify | `src/signing.rs` | `sign_local_media_url(s)` (batch), `verify_local_media_signature` (constant-time), `is_safe_key`, `encode_uri_component` (JS `encodeURIComponent` parity) |
| `media/media-queue/derivatives.ts` manifest predicates | `src/manifest.rs` | `classify_manifest(s)` — usable-derivative + missing-AVIF, batch |
| `storage/storage-keys.ts` parse/serve/mime | `src/storage_key.rs` | `parse_storage_key`, `can_serve_media_file`, `mime_type_for_key` |

## What is deliberately NOT here (verified exclusions)

- **Image codecs / derivatives / EXIF stripping.** sharp is native
  libvips; a Rust re-encode buys no codec speed and risks output drift
  (AVIF/WebP settings were measured 2026-11-03). Chat-media EXIF strip
  and derivative generation stay sharp. The audit's B1/B3 wins are TS
  orchestration (worker concurrency, AVIF queue split, queueing the
  chat re-encode) — separate work, not a Rust rewrite.
- **A Rust thumbnail/queue worker.** It would duplicate BullMQ, Prisma
  tenant context and storage wiring to orchestrate the same sharp
  calls. Wrong chunk.
- **Retention sweeping.** `inbox-media-retention.service.ts` already
  mirrors its predicate in SQL; the remaining scan classification is
  the manifest module above.
- **Streaming upload rewrite (audit B2).** Real, but it is a TS
  plumbing change (stream hash + multipart), not Rust. This crate
  removes the synchronous-hash event-loop block; it does not claim
  the streaming memory win.

## Why a napi library, not a service

Same decision as `apps/analytics-compute`: the inputs (file buffers,
keys, manifests) already live in the backend process; a service would
add a network hop, a deploy unit and a new failure mode to move bytes
that are already here. Coarse batch calls as napi-rs `AsyncTask`s run
on the libuv pool, off the event loop. `Buffer` inputs are copied to
owned `Vec<u8>` on the JS thread first — napi-rs v3 documents that the
JS backing store is shared and mutable, so borrowing it on a worker
thread would be a data race. The copy is a memcpy; what it buys is
that hashing up to 25 MB no longer blocks the event loop (the TS
`createHash(...).update(buffer)` call is synchronous).

Honest limits: Node's SHA-256/HMAC are already native OpenSSL — Rust
is not claimed faster per byte. The wins are off-event-loop execution,
one coarse call per batch instead of N JS calls, rayon parallelism
across a batch, and one storage-config read per push-media set
(adapter/storage batch wiring). No benchmarks are claimed: none were
measured.

## Parity rule

Every port reproduces TS semantics exactly, including quirks — e.g.
the TS TIFF magic rule ANDs two alternative signatures, so TIFF never
passes `validateMagicBytes` today; the Rust port preserves that (a
flag-dependent acceptance change would be a silent behaviour change).
The adapter additionally confirms any native magic rejection with the
JS validator before throwing. Signed URLs are byte-identical
(HMAC-SHA256 over `key\n{exp}`, JS `encodeURIComponent` key encoding)
and verify cross-implementation; a shared reference vector pins this
in both test suites.

## Crates (verified latest stable, 2026-12-09)

- `sha2 0.11` + `hmac 0.13` — RustCrypto current pair (digest 0.11);
  do not mix with sha2 0.10 / hmac 0.12.
- `subtle 2` — constant-time tag comparison.
- `rayon 1` — batch parallelism (indexed collect preserves order;
  parallel == sequential asserted in tests).
- `serde`/`serde_json 1` — boundary JSON.
- `napi`/`napi-derive 3` — optional, feature `napi`.

## Build, test, lint

```sh
cargo test                  # pure core, no Node-API dependency
cargo test --features napi  # + napi binding compiles
cargo clippy --all-targets --features napi
cargo fmt --check
```

## Native packaging (remaining rollout step, not done here)

```sh
napi build --release   # in apps/media-compute, produces the .node artifact
```

The backend runner is Alpine (musl), so the artifact must be built
for `x86_64-unknown-linux-musl` and copied into the image (adapter
candidates include `/app/media-compute.node` and
`MEDIA_COMPUTE_NATIVE_PATH`; the Dockerfile media-native stage bakes
it in). If no binding loads, the adapter warns once and JS serves
everything — the safe default. Both flags default OFF.

## Rollout (shadow parity first)

```sh
# default: JS compute, byte-for-byte as before
MEDIA_COMPUTE_RUST_PARITY=1  # shadow: both compute, JS returned, mismatches logged
MEDIA_COMPUTE_RUST=1         # Rust first, JS fallback on any native failure
MEDIA_COMPUTE_NATIVE_PATH=/path/to/media-compute.node
```

Parity wins over the serving flag, so a soak can never serve Rust
results by accident. Mismatch logs carry paths/verdicts only — never
the signing secret, a signature, a signed URL, or file content. Soak
sequence: enable parity on staging, confirm the one-line
`native Rust binding loaded … shadow mode` log (absence = binding not
found, JS only, soak not running), watch for
`[media-compute] parity mismatch` across real ingest / push-media /
backfill traffic, and only then flip `MEDIA_COMPUTE_RUST=1` (parity
off) with the same loaded-binding log as flip proof.
