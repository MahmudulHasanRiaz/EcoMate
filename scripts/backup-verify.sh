#!/bin/sh
# EcoMate offline-backup archive verifier (slice-D packet, new).
# Verifies an archive produced by scripts/backup.sh WITHOUT restoring:
#   1. .sha256 sidecar present and matching (required by default)
#   2. .enc archives decrypt (AES-256-GCM tag) via backup-crypto.mjs
#   3. tar entries are safe (no absolute paths, no .., no links)
#   4. backup-manifest.json parses; every listed dump exists with the
#      recorded size and sha256; dump.sql present and non-empty
#   5. platform.sql + auth.sql present (REQUIRE_ALL_DBS=1, default)
# Exit 0 = verified. Any failure exits 1 and prints why. Read-only:
# extraction happens in a private temp dir that is removed on exit.
#
# Usage: sh scripts/backup-verify.sh <archive.tar.gz[.enc]>
# Env:   BACKUP_ENCRYPTION_KEY  required for .enc archives
#        REQUIRE_ALL_DBS=0      allow legacy tenant-only archives
#        ALLOW_MISSING_SIDECAR=1  downgrade missing sidecar to warning
#                                 (drill evidence must not use this)
set -eu
umask 077

ARCHIVE="${1:?usage: backup-verify.sh <archive.tar.gz[.enc]>}"
[ -f "$ARCHIVE" ] || { echo "verify: no such file: $ARCHIVE" >&2; exit 1; }
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REQUIRE_ALL_DBS="${REQUIRE_ALL_DBS:-1}"

if [ -f "$ARCHIVE.sha256" ]; then
  (cd "$(dirname "$ARCHIVE")" && sha256sum -c "$(basename "$ARCHIVE").sha256" >/dev/null) \
    || { echo "verify: FAIL sha256 sidecar mismatch" >&2; exit 1; }
  echo "verify: sha256 sidecar OK"
elif [ "${ALLOW_MISSING_SIDECAR:-0}" = "1" ]; then
  echo "verify: WARNING no .sha256 sidecar (integrity unverified)" >&2
else
  echo "verify: FAIL no .sha256 sidecar — refusing (set ALLOW_MISSING_SIDECAR=1 only for legacy archives)" >&2
  exit 1
fi

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT INT TERM

PLAIN="$ARCHIVE"
case "$ARCHIVE" in
  *.enc)
    : "${BACKUP_ENCRYPTION_KEY:?BACKUP_ENCRYPTION_KEY is required for .enc archives}"
    PLAIN="$WORK/archive.tar.gz"
    node "$SCRIPT_DIR/backup-crypto.mjs" decrypt "$ARCHIVE" "$PLAIN" \
      || { echo "verify: FAIL decrypt (wrong key or corrupted archive)" >&2; exit 1; }
    echo "verify: decrypt OK (GCM tag verified)"
    ;;
esac

# Entry safety: reject absolute paths, parent traversal, and link entries
# before extracting anything.
tar -tzf "$PLAIN" > "$WORK/entries.txt" \
  || { echo "verify: FAIL not a readable tar.gz" >&2; exit 1; }
while IFS= read -r entry; do
  case "$entry" in
    /*|*../*|../*|*/..)
      echo "verify: FAIL unsafe tar entry: $entry" >&2; exit 1 ;;
  esac
done < "$WORK/entries.txt"
if tar -tvzf "$PLAIN" | grep -q '^[lh]'; then
  echo "verify: FAIL archive contains link entries" >&2; exit 1
fi

mkdir "$WORK/x"
tar -xzf "$PLAIN" -C "$WORK/x"
# backup.sh archives "./dump.sql" style; normalise to the dir holding
# the manifest.
ROOT="$WORK/x"
[ -f "$ROOT/backup-manifest.json" ] || {
  echo "verify: FAIL no backup-manifest.json in archive" >&2; exit 1; }

# Manifest cross-check (node is already a backup-path dependency).
MANIFEST="$ROOT/backup-manifest.json" ROOT="$ROOT" node <<'NODE'
const fs = require('fs'), crypto = require('crypto'), path = require('path');
const root = process.env.ROOT;
const m = JSON.parse(fs.readFileSync(process.env.MANIFEST, 'utf8'));
if (m.format !== 'ecomate-offline-backup') {
  console.error(`verify: FAIL unknown manifest format: ${m.format}`); process.exit(1);
}
if (!Array.isArray(m.databases) || m.databases.length === 0) {
  console.error('verify: FAIL manifest lists no databases'); process.exit(1);
}
for (const d of m.databases) {
  if (!/^[A-Za-z0-9._-]+$/.test(d.file)) {
    console.error(`verify: FAIL unsafe manifest file name: ${d.file}`); process.exit(1);
  }
  const p = path.join(root, d.file);
  if (!fs.existsSync(p)) {
    console.error(`verify: FAIL manifest lists ${d.file} but it is absent`); process.exit(1);
  }
  const buf = fs.readFileSync(p);
  const hash = crypto.createHash('sha256').update(buf).digest('hex');
  if (buf.length !== d.sizeBytes || hash !== d.sha256) {
    console.error(`verify: FAIL ${d.file} size/sha256 does not match manifest`); process.exit(1);
  }
  if (buf.length === 0) {
    console.error(`verify: FAIL ${d.file} is empty`); process.exit(1);
  }
  console.log(`verify: ${d.file} OK (${buf.length} bytes)`);
}
console.log(`verify: manifest createdAt=${m.createdAt || 'unknown'} databases=${m.databases.map(d => d.file).join(',')}`);
NODE

for f in dump.sql; do
  [ -s "$ROOT/$f" ] || { echo "verify: FAIL $f missing/empty" >&2; exit 1; }
done
if [ "$REQUIRE_ALL_DBS" = "1" ]; then
  for f in platform.sql auth.sql; do
    [ -s "$ROOT/$f" ] || {
      echo "verify: FAIL $f missing — this is NOT a full 3-DB backup (REQUIRE_ALL_DBS=0 to accept legacy)" >&2
      exit 1; }
  done
fi
echo "verify: PASS $ARCHIVE"
