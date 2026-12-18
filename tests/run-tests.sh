#!/bin/sh
# Slice-D packet tests. No database, no network: sibling repo scripts
# (backup.sh / restore.sh / backup-crypto.mjs) are stubbed/copied into a
# temp dir exactly as they would sit beside the new scripts in scripts/.
# The real backup-crypto.mjs is required for the encryption round-trip:
# point BACKUP_CRYPTO_SRC at it, or the crypto-dependent cases are
# reported as SKIP (never silently passed).
#
# Usage: sh run-tests.sh [path-to-real-backup-crypto.mjs]
set -u
SRC_DIR="$(cd "$(dirname "$0")/../scripts" && pwd)"
CRYPTO_SRC="${1:-${BACKUP_CRYPTO_SRC:-}}"
PASS=0; FAIL=0; SKIP=0

ok()   { PASS=$((PASS+1)); echo "ok   - $1"; }
bad()  { FAIL=$((FAIL+1)); echo "FAIL - $1"; }
skip() { SKIP=$((SKIP+1)); echo "skip - $1"; }
# expect_exit <name> <wanted> <cmd...>
expect_exit() {
  name="$1"; wanted="$2"; shift 2
  "$@" >/tmp/slice-d-test-out.txt 2>&1
  got=$?
  if [ "$got" -eq "$wanted" ]; then ok "$name (exit $got)";
  else bad "$name (wanted exit $wanted, got $got)"; sed 's/^/       /' /tmp/slice-d-test-out.txt; fi
}

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT INT TERM
BIN="$WORK/bin"; SCRIPTS="$WORK/scripts"; BACKUPS="$WORK/backups"
mkdir -p "$BIN" "$SCRIPTS" "$BACKUPS"
cp "$SRC_DIR"/*.sh "$SCRIPTS/"

# --- stubs for the existing repo scripts -------------------------------
cat > "$SCRIPTS/backup.sh" <<'EOF'
#!/bin/sh
# stub: writes a 3-DB archive like the real backup.sh
set -eu
BACKUP_DIR="${BACKUP_DIR:-./backups}"; mkdir -p "$BACKUP_DIR"
W="$(mktemp -d)"; trap 'rm -rf "$W"' EXIT
for f in dump.sql platform.sql auth.sql; do
  printf -- '-- PostgreSQL database dump\n-- %s\nSELECT 1;\n' "$f" > "$W/$f"
done
{
  echo '{'; echo '  "format": "ecomate-offline-backup",'; echo '  "version": 1,'
  echo "  \"createdAt\": \"$(date -u +%Y-%m-%dT%H:%M:%SZ)\","
  echo '  "databases": ['
  first=1
  for f in dump.sql platform.sql auth.sql; do
    [ "$first" -eq 1 ] || echo ','
    first=0
    printf '    {"file": "%s", "sizeBytes": %s, "sha256": "%s"}' \
      "$f" "$(wc -c < "$W/$f" | tr -d ' ')" "$(sha256sum "$W/$f" | awk '{print $1}')"
  done
  echo ''; echo '  ]'; echo '}'
} > "$W/backup-manifest.json"
A="$BACKUP_DIR/ecomate-backup-20990101T000000Z.tar.gz"
tar -czf "$A" -C "$W" .
if [ -n "${BACKUP_ENCRYPTION_KEY:-}" ]; then
  node "$(dirname "$0")/backup-crypto.mjs" encrypt "$A" "$A.enc"
  rm -f "$A"; A="$A.enc"
fi
sha256sum "$A" > "$A.sha256"
echo "backup: wrote $A"
EOF
cat > "$SCRIPTS/restore.sh" <<'EOF'
#!/bin/sh
# stub: records that the destructive replay was reached
echo "STUB-RESTORE-REACHED $1"
EOF
if [ -n "$CRYPTO_SRC" ] && [ -f "$CRYPTO_SRC" ]; then
  cp "$CRYPTO_SRC" "$SCRIPTS/backup-crypto.mjs"
  HAVE_CRYPTO=1
else
  HAVE_CRYPTO=0
fi
# stub psql for restore-verify
cat > "$BIN/psql" <<'EOF'
#!/bin/sh
echo "stub-psql-result"
EOF
chmod +x "$BIN/psql" "$SCRIPTS"/*.sh
PATH="$BIN:$PATH"; export PATH

KEY="$(printf 'ab%.0s' $(seq 1 32))"   # 64 hex chars
SCRATCH_T="postgresql://postgres:x@localhost:5432/ecomate_scratch"
SCRATCH_P="postgresql://postgres:x@localhost:5432/ecomate_platform_scratch"
SCRATCH_A="postgresql://postgres:x@localhost:5432/ecomate_auth_scratch"

# --- backup-full fail-closed -------------------------------------------
expect_exit "backup-full refuses missing AUTH_DATABASE_URL" 1 \
  env -i PATH="$PATH" DATABASE_URL="$SCRATCH_T" PLATFORM_DATABASE_URL="$SCRATCH_P" \
    BACKUP_ENCRYPTION_KEY="$KEY" BACKUP_DIR="$BACKUPS" \
    sh "$SCRIPTS/backup-full.sh"
expect_exit "backup-full refuses missing encryption key" 1 \
  env -i PATH="$PATH" DATABASE_URL="$SCRATCH_T" PLATFORM_DATABASE_URL="$SCRATCH_P" \
    AUTH_DATABASE_URL="$SCRATCH_A" BACKUP_DIR="$BACKUPS" \
    sh "$SCRIPTS/backup-full.sh"
expect_exit "backup-full refuses duplicate database names" 1 \
  env -i PATH="$PATH" DATABASE_URL="$SCRATCH_T" PLATFORM_DATABASE_URL="$SCRATCH_T" \
    AUTH_DATABASE_URL="$SCRATCH_A" BACKUP_ENCRYPTION_KEY="$KEY" BACKUP_DIR="$BACKUPS" \
    sh "$SCRIPTS/backup-full.sh"

if [ "$HAVE_CRYPTO" = "1" ]; then
  expect_exit "backup-full writes+verifies encrypted 3-DB archive" 0 \
    env -i PATH="$PATH" DATABASE_URL="$SCRATCH_T" PLATFORM_DATABASE_URL="$SCRATCH_P" \
      AUTH_DATABASE_URL="$SCRATCH_A" BACKUP_ENCRYPTION_KEY="$KEY" BACKUP_DIR="$BACKUPS" \
      sh "$SCRIPTS/backup-full.sh"
  ARCHIVE="$(ls "$BACKUPS"/*.tar.gz.enc 2>/dev/null | head -n 1)"
  expect_exit "backup-verify passes good archive" 0 \
    env -i PATH="$PATH" BACKUP_ENCRYPTION_KEY="$KEY" \
      sh "$SCRIPTS/backup-verify.sh" "$ARCHIVE"
  expect_exit "backup-verify fails wrong key" 1 \
    env -i PATH="$PATH" BACKUP_ENCRYPTION_KEY="$(printf 'cd%.0s' $(seq 1 32))" \
      sh "$SCRIPTS/backup-verify.sh" "$ARCHIVE"
  # tamper: flip bytes, keep sidecar -> sidecar check must catch it
  cp "$ARCHIVE" "$WORK/tampered.tar.gz.enc"; cp "$ARCHIVE.sha256" "$WORK/tampered.tar.gz.enc.sha256"
  printf 'XXXX' >> "$WORK/tampered.tar.gz.enc"
  expect_exit "backup-verify fails tampered archive" 1 \
    env -i PATH="$PATH" BACKUP_ENCRYPTION_KEY="$KEY" \
      sh "$SCRIPTS/backup-verify.sh" "$WORK/tampered.tar.gz.enc"
  # missing sidecar refused by default
  cp "$ARCHIVE" "$WORK/nosidecar.tar.gz.enc"
  expect_exit "backup-verify refuses missing sidecar" 1 \
    env -i PATH="$PATH" BACKUP_ENCRYPTION_KEY="$KEY" \
      sh "$SCRIPTS/backup-verify.sh" "$WORK/nosidecar.tar.gz.enc"
else
  skip "crypto round-trip cases (pass path to real backup-crypto.mjs)"
  ARCHIVE=""
fi

# tenant-only archive must fail REQUIRE_ALL_DBS=1
LEGACY="$WORK/legacy"; mkdir -p "$LEGACY"
printf -- '-- dump\nSELECT 1;\n' > "$LEGACY/dump.sql"
H="$(sha256sum "$LEGACY/dump.sql" | awk '{print $1}')"; S="$(wc -c < "$LEGACY/dump.sql" | tr -d ' ')"
printf '{"format":"ecomate-offline-backup","version":1,"createdAt":"2099-01-01T00:00:00Z","databases":[{"file":"dump.sql","sizeBytes":%s,"sha256":"%s"}]}\n' \
  "$S" "$H" > "$LEGACY/backup-manifest.json"
tar -czf "$WORK/legacy.tar.gz" -C "$LEGACY" .
sha256sum "$WORK/legacy.tar.gz" > "$WORK/legacy.tar.gz.sha256"
expect_exit "backup-verify refuses tenant-only archive by default" 1 \
  env -i PATH="$PATH" sh "$SCRIPTS/backup-verify.sh" "$WORK/legacy.tar.gz"
expect_exit "backup-verify accepts tenant-only with REQUIRE_ALL_DBS=0" 0 \
  env -i PATH="$PATH" REQUIRE_ALL_DBS=0 sh "$SCRIPTS/backup-verify.sh" "$WORK/legacy.tar.gz"

# --- restore-scratch guards --------------------------------------------
if [ -n "$ARCHIVE" ]; then
  expect_exit "restore-scratch refuses production target env" 1 \
    env -i PATH="$PATH" CONFIRM=restore-scratch RESTORE_TARGET_ENV=production \
      DATABASE_URL="$SCRATCH_T" PLATFORM_DATABASE_URL="$SCRATCH_P" \
      AUTH_DATABASE_URL="$SCRATCH_A" BACKUP_ENCRYPTION_KEY="$KEY" \
      sh "$SCRIPTS/restore-scratch.sh" "$ARCHIVE"
  expect_exit "restore-scratch refuses live database name" 1 \
    env -i PATH="$PATH" CONFIRM=restore-scratch RESTORE_TARGET_ENV=scratch \
      DATABASE_URL="postgresql://postgres:x@localhost:5432/ecomate" \
      PLATFORM_DATABASE_URL="$SCRATCH_P" AUTH_DATABASE_URL="$SCRATCH_A" \
      BACKUP_ENCRYPTION_KEY="$KEY" \
      sh "$SCRIPTS/restore-scratch.sh" "$ARCHIVE"
  expect_exit "restore-scratch refuses unlabelled database name" 1 \
    env -i PATH="$PATH" CONFIRM=restore-scratch RESTORE_TARGET_ENV=scratch \
      DATABASE_URL="postgresql://postgres:x@localhost:5432/ecomate_copy" \
      PLATFORM_DATABASE_URL="$SCRATCH_P" AUTH_DATABASE_URL="$SCRATCH_A" \
      BACKUP_ENCRYPTION_KEY="$KEY" \
      sh "$SCRIPTS/restore-scratch.sh" "$ARCHIVE"
  expect_exit "restore-scratch refuses missing CONFIRM" 1 \
    env -i PATH="$PATH" RESTORE_TARGET_ENV=scratch \
      DATABASE_URL="$SCRATCH_T" PLATFORM_DATABASE_URL="$SCRATCH_P" \
      AUTH_DATABASE_URL="$SCRATCH_A" BACKUP_ENCRYPTION_KEY="$KEY" \
      sh "$SCRIPTS/restore-scratch.sh" "$ARCHIVE"
  expect_exit "restore-scratch reaches replay for scratch targets" 0 \
    env -i PATH="$PATH" CONFIRM=restore-scratch RESTORE_TARGET_ENV=scratch \
      DATABASE_URL="$SCRATCH_T" PLATFORM_DATABASE_URL="$SCRATCH_P" \
      AUTH_DATABASE_URL="$SCRATCH_A" BACKUP_ENCRYPTION_KEY="$KEY" \
      sh "$SCRIPTS/restore-scratch.sh" "$ARCHIVE"
else
  skip "restore-scratch cases (need crypto archive)"
fi

# --- volume-backup ------------------------------------------------------
mkdir -p "$WORK/vol-license" "$WORK/vol-exports" "$WORK/vol-pg"
echo key-material > "$WORK/vol-license/app.key"
echo export > "$WORK/vol-exports/tenant.json"
echo 16 > "$WORK/vol-pg/PG_VERSION"
expect_exit "volume-backup refuses plaintext by default" 1 \
  env -i PATH="$PATH" VOLUMES="license:$WORK/vol-license" BACKUP_DIR="$BACKUPS" \
    sh "$SCRIPTS/volume-backup.sh"
expect_exit "volume-backup refuses Postgres datadir" 1 \
  env -i PATH="$PATH" VOLUMES="pg:$WORK/vol-pg" BACKUP_DIR="$BACKUPS" ALLOW_PLAINTEXT=1 \
    sh "$SCRIPTS/volume-backup.sh"
expect_exit "volume-backup refuses relative path" 1 \
  env -i PATH="$PATH" VOLUMES="license:relative/path" BACKUP_DIR="$BACKUPS" ALLOW_PLAINTEXT=1 \
    sh "$SCRIPTS/volume-backup.sh"
expect_exit "volume-backup archives named volumes" 0 \
  env -i PATH="$PATH" VOLUMES="license:$WORK/vol-license exports:$WORK/vol-exports" \
    BACKUP_DIR="$BACKUPS" ALLOW_PLAINTEXT=1 \
    sh "$SCRIPTS/volume-backup.sh"

# --- freshness ----------------------------------------------------------
FRESH="$WORK/fresh"; mkdir -p "$FRESH"
expect_exit "freshness: empty dir is stale (exit 2)" 2 \
  env -i PATH="$PATH" BACKUP_DIR="$FRESH" sh "$SCRIPTS/backup-freshness-check.sh"
touch "$FRESH/ecomate-backup-20990101T000000Z.tar.gz.enc"
expect_exit "freshness: new archive OK" 0 \
  env -i PATH="$PATH" BACKUP_DIR="$FRESH" sh "$SCRIPTS/backup-freshness-check.sh"
touch -d '3 days ago' "$FRESH/ecomate-backup-20990101T000000Z.tar.gz.enc" 2>/dev/null \
  || touch -t 202001010000 "$FRESH/ecomate-backup-20990101T000000Z.tar.gz.enc"
expect_exit "freshness: 3-day-old archive is stale (exit 2)" 2 \
  env -i PATH="$PATH" BACKUP_DIR="$FRESH" MAX_AGE_HOURS=26 \
    sh "$SCRIPTS/backup-freshness-check.sh"

# --- restore-verify -----------------------------------------------------
expect_exit "restore-verify refuses live database name" 1 \
  env -i PATH="$PATH" DATABASE_URL="postgresql://postgres:x@localhost:5432/ecomate" \
    PLATFORM_DATABASE_URL="$SCRATCH_P" AUTH_DATABASE_URL="$SCRATCH_A" \
    sh "$SCRIPTS/restore-verify.sh"
expect_exit "restore-verify runs read-only checks on scratch" 0 \
  env -i PATH="$PATH" DATABASE_URL="$SCRATCH_T" \
    PLATFORM_DATABASE_URL="$SCRATCH_P" AUTH_DATABASE_URL="$SCRATCH_A" \
    COUNT_TABLES_TENANT="Order Product" \
    sh "$SCRIPTS/restore-verify.sh"
expect_exit "restore-verify refuses unsafe table name" 1 \
  env -i PATH="$PATH" DATABASE_URL="$SCRATCH_T" \
    PLATFORM_DATABASE_URL="$SCRATCH_P" AUTH_DATABASE_URL="$SCRATCH_A" \
    COUNT_TABLES_TENANT='Order";DROP' \
    sh "$SCRIPTS/restore-verify.sh"

echo "----"
echo "pass=$PASS fail=$FAIL skip=$SKIP"
[ "$FAIL" -eq 0 ]
