#!/usr/bin/env python3
"""Regenerate inventory.tsv: every .sql under apps/ + packages/.

Prep tool only (Packet 37G). Read-only scan, sha256 per file so a
Go/Rust consumer can pin the exact shared-SQL bytes it was built
against. Run from repo root:
  python3 docs/prisma-migration/go-rust-sql-contract/generate-inventory.py
  python3 docs/prisma-migration/go-rust-sql-contract/generate-inventory.py --check
--check (Packet 42H) compares without writing: exit 1 on any drift
between the committed inventory.tsv and the .sql files on disk.
"""
import hashlib
import os
import sys

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", ".."))
OUT = os.path.join(os.path.dirname(__file__), "inventory.tsv")


def classify(path: str) -> str:
    parts = path.split("/")
    app = parts[1] if len(parts) > 1 else "?"
    if "/docs/prep/" in path:
        # Prep DDL (e.g. auth member-index-a): DO NOT APPLY, never a
        # live migration/rollback companion. Checked first so its
        # rollback.sql is not miscounted as a live rollback.
        kind = "prep-not-applied"
    elif path.endswith("/rollback.sql"):
        kind = "rollback"
    elif "/prisma/migrations/" in path:
        kind = "migration"
    elif "/test/golden/" in path:
        kind = "golden-schema-test-only"
    elif "/scripts/" in path:
        kind = "script-manual"
    elif "/prisma/" in path:
        kind = "prisma-other"
    else:
        kind = "other"
    return f"{app}\t{kind}"


rows = []
for base in ("apps", "packages"):
    for dirpath, dirnames, filenames in os.walk(os.path.join(ROOT, base)):
        dirnames[:] = [d for d in dirnames
                       if d not in ("node_modules", "dist", ".next")]
        for name in filenames:
            if not name.endswith(".sql"):
                continue
            full = os.path.join(dirpath, name)
            rel = os.path.relpath(full, ROOT)
            with open(full, "rb") as fh:
                data = fh.read()
            rows.append((rel, classify(rel), len(data),
                         hashlib.sha256(data).hexdigest()))

rows.sort()
content = "path\tapp\tkind\tbytes\tsha256\n" + "".join(
    f"{rel}\t{cls}\t{size}\t{digest}\n" for rel, cls, size, digest in rows
)
if "--check" in sys.argv:
    current = ""
    if os.path.exists(OUT):
        with open(OUT, encoding="utf-8") as fh:
            current = fh.read()
    if current != content:
        print(f"inventory DRIFT: committed inventory.tsv != {len(rows)} .sql on disk; "
              "regenerate with generate-inventory.py")
        sys.exit(1)
    print(f"inventory OK: {len(rows)} .sql files match inventory.tsv")
    sys.exit(0)
with open(OUT, "w", encoding="utf-8") as fh:
    fh.write(content)
print(f"{len(rows)} .sql files -> {os.path.relpath(OUT, ROOT)}")
sys.exit(0)
