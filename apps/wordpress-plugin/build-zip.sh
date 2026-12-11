#!/usr/bin/env bash
# Build an installable EcoMate Companion plugin zip.
# Usage: apps/wordpress-plugin/build-zip.sh [output-dir]
# Default output: apps/wordpress-plugin/dist/ecomate-companion-<version>.zip
# The zip contains a single top-level ecomate-companion/ folder, as required
# by Plugins -> Add New -> Upload and by WordPress.org.
set -euo pipefail
cd "$(dirname "$0")"
PLUGIN_DIR="ecomate-companion"
MAIN="$PLUGIN_DIR/ecomate-companion.php"
README="$PLUGIN_DIR/readme.txt"
OUT_DIR="${1:-dist}"
mkdir -p "$OUT_DIR"

version=$(sed -n 's/^[[:space:]]*\*[[:space:]]*Version:[[:space:]]*//p' "$MAIN" | head -1 | tr -d '[:space:]')
stable=$(sed -n 's/^Stable tag:[[:space:]]*//p' "$README" | head -1 | tr -d '[:space:]')
constant=$(sed -n "s/.*ECOMATE_COMPANION_VERSION', '\([^']*\)'.*/\1/p" "$MAIN" | head -1)
[ -n "$version" ] || { echo "ERROR: no Version header in $MAIN" >&2; exit 1; }
[ "$version" = "$stable" ] || { echo "ERROR: Version $version != readme Stable tag $stable" >&2; exit 1; }
[ "$version" = "$constant" ] || { echo "ERROR: Version $version != ECOMATE_COMPANION_VERSION $constant" >&2; exit 1; }
grep -q 'Plugin Name:' "$MAIN" || { echo "ERROR: no Plugin Name header" >&2; exit 1; }

# Secret / private-code gate: fail on anything that looks like a credential
# value or private key. Field names (e.g. bridge_secret) are fine; values are not.
if grep -RInE '(BEGIN [A-Z ]*PRIVATE KEY|AKIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9]{20,}|xox[bap]-[A-Za-z0-9-]{10,})' "$PLUGIN_DIR"; then
  echo "ERROR: possible secret in plugin source" >&2; exit 1
fi

# Syntax gates when tools are available (CI/release machine should have php).
if command -v php >/dev/null 2>&1; then
  find "$PLUGIN_DIR" -name '*.php' -print0 | xargs -0 -n1 php -l >/dev/null
  echo "php -l: OK"
else
  echo "WARN: php not found, skipping php -l" >&2
fi
if command -v node >/dev/null 2>&1; then
  find "$PLUGIN_DIR" -name '*.js' -print0 | xargs -0 -n1 node --check
  echo "node --check: OK"
fi

OUT="$OUT_DIR/ecomate-companion-$version.zip"
rm -f "$OUT"
# Allowlist packaging (never ship dev/test/secret files) + deterministic zip:
# sorted entries, fixed timestamp, fixed permissions.
python3 - "$PLUGIN_DIR" "$OUT" <<'PY'
import os, sys, zipfile
src, out = sys.argv[1], sys.argv[2]
allowed_ext = {".php", ".js", ".css", ".txt", ".png", ".jpg", ".jpeg", ".svg", ".mo", ".po", ".pot", ".json"}
skip_dirs = {".git", "node_modules", "tests", "test", ".github"}
skip_files = {".DS_Store", ".env", "composer.lock", "package-lock.json"}
entries = []
for root, dirs, files in os.walk(src):
    dirs[:] = sorted(d for d in dirs if d not in skip_dirs)
    for f in sorted(files):
        if f in skip_files or os.path.splitext(f)[1].lower() not in allowed_ext:
            print(f"skip {os.path.join(root, f)}"); continue
        full = os.path.join(root, f)
        entries.append((full, os.path.join("ecomate-companion", os.path.relpath(full, src))))
entries.sort(key=lambda e: e[1])
with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as z:
    for full, arc in entries:
        info = zipfile.ZipInfo(arc, date_time=(1980, 1, 1, 0, 0, 0))
        info.external_attr = 0o644 << 16
        info.compress_type = zipfile.ZIP_DEFLATED
        z.writestr(info, open(full, "rb").read())
print(f"wrote {out} ({len(entries)} files)")
PY
python3 -c "import zipfile,sys; z=zipfile.ZipFile(sys.argv[1]); print('\n'.join(z.namelist())); assert z.testzip() is None" "$OUT"
sha256sum "$OUT" 2>/dev/null || shasum -a 256 "$OUT"
