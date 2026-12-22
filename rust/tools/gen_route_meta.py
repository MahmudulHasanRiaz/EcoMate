#!/usr/bin/env python3
"""Generate the per-route RouteMeta table from Node controller decorators.

Node truth (main 69d487c): guard metadata lives in decorators on
controller classes and handler methods. inventory/routes.csv captured
only part of it (365 tenant routes show empty guards_permissions while
their controllers carry class/handler decorators, e.g. accounting), so
this script parses the controller sources directly.

Usage:
  gen_route_meta.py --src <dir with apps/backend/src/**/*.controller.ts>
                    [--routes-csv inventory/routes.csv]  (cross-check)
                    --out crates/ecomate-api/src/guard/route_meta_table.rs

Merge semantics mirror the Node guards:
  Public/Roles/Permissions/PermissionsAny/OwnScoped/BillingArea/
  RevenueWrite/SkipSubscription/SkipTenant/RequiresLimit:
      handler overrides class (Reflector.getAllAndOverride)
  RequiresFeature: UNION of class + handler (FeatureGuard)
"""
import argparse
import csv
import os
import re
import sys

# Imported feature constants resolved from their defining modules
# (verified on main 69d487c; see ROUTE-META-COVERAGE.md).
CONSTANTS = {
    "ORDER_SMS_FEATURE": "admin_notifications",   # order-sms.service.ts
    "REFERRAL_FEATURE": "storefront_referral",    # referrals.controller.ts
    "MIGRATION_FEATURE_KEY": "store_migration",   # migration-protocol.ts
}

META_DECORATORS = {
    "Public", "Roles", "Permissions", "PermissionsAny", "OwnScoped",
    "RequiresFeature", "BillingArea", "RevenueWrite",
    "SkipSubscription", "SkipTenant", "RequiresLimit",
}
HTTP_DECORATORS = {"Get": "GET", "Post": "POST", "Put": "PUT",
                   "Patch": "PATCH", "Delete": "DELETE", "All": "ALL",
                   "Head": "HEAD", "Options": "OPTIONS"}


def strip_comments(src: str) -> str:
    out, i, n = [], 0, len(src)
    state = None  # None | "'" | '"' | '`' | 'line' | 'block'
    while i < n:
        c, nxt = src[i], src[i + 1] if i + 1 < n else ""
        if state is None:
            if c == "/" and nxt == "/":
                state = "line"; i += 2; continue
            if c == "/" and nxt == "*":
                state = "block"; i += 2; continue
            if c in "'\"`":
                state = c
            out.append(c); i += 1
        elif state == "line":
            if c == "\n":
                state = None; out.append(c)
            i += 1
        elif state == "block":
            if c == "*" and nxt == "/":
                state = None; i += 2; continue
            if c == "\n":
                out.append(c)
            i += 1
        else:
            out.append(c)
            if c == "\\":
                if i + 1 < n:
                    out.append(src[i + 1]); i += 2; continue
            elif c == state:
                state = None
            i += 1
    return "".join(out)


def gap_is_blank(gap: str) -> bool:
    gap = re.sub(r"/\*.*?\*/", "", gap, flags=re.S)
    gap = re.sub(r"//[^\n]*", "", gap)
    return gap.strip() == ""


def find_decorators(src: str):
    """Yield (start, end, name, args_text) for every @Name(...) decorator."""
    for m in re.finditer(r"@([A-Za-z_][A-Za-z0-9_]*)\s*\(", src):
        depth, i, quote = 0, m.end() - 1, None
        while i < len(src):
            c = src[i]
            if quote:
                if c == "\\":
                    i += 1
                elif c == quote:
                    quote = None
            elif c in "'\"`":
                quote = c
            elif c == "(":
                depth += 1
            elif c == ")":
                depth -= 1
                if depth == 0:
                    break
            i += 1
        yield m.start(), i + 1, m.group(1), src[m.end():i]


def string_args(args: str):
    """String literals + resolved constants in decorator args."""
    vals = re.findall(r"'([^']*)'|\"([^\"]*)\"", args)
    out = [a or b for a, b in vals]
    rest = re.sub(r"'[^']*'|\"[^\"]*\"", "", args)
    for ident in re.findall(r"[A-Z][A-Z0-9_]{2,}", rest):
        if ident in CONSTANTS:
            out.append(CONSTANTS[ident])
        else:
            out.append(f"UNRESOLVED:{ident}")
    return out


def parse_file(path: str, rel: str):
    src = strip_comments(open(path).read())
    decs = list(find_decorators(src))
    routes, unresolved = [], []
    # Class spans: decorators immediately preceding `export class Name`
    classes = []
    for m in re.finditer(r"export\s+class\s+(\w+)", src):
        # keep only the contiguous decorator block touching the class
        block, cursor = [], m.start()
        for d in sorted((d for d in decs if d[1] <= m.start()),
                        key=lambda x: x[0], reverse=True):
            if gap_is_blank(src[d[1]:cursor]):
                block.append(d); cursor = d[0]
            else:
                break
        classes.append((m.start(), m.group(1), list(reversed(block))))
    for idx, (cstart, cname, cdecs) in enumerate(classes):
        cend = classes[idx + 1][0] if idx + 1 < len(classes) else len(src)
        ctrl_paths = [""]
        class_meta = {}
        for _, _, name, args in cdecs:
            if name == "Controller":
                ctrl_paths = string_args(args) or [""]
            elif name in META_DECORATORS:
                class_meta[name] = args
        # Handlers: HTTP decorator + following meta decorators, then
        # the method name. Collect decorator blocks inside the class.
        body_decs = [d for d in decs if cstart < d[0] < cend]
        i = 0
        while i < len(body_decs):
            start, end, name, args = body_decs[i]
            if name not in HTTP_DECORATORS:
                i += 1
                continue
            block = [(name, args)]
            j, cursor = i + 1, end
            # meta decorators may precede or follow the HTTP decorator;
            # walk forward while only whitespace separates them
            while j < len(body_decs) and gap_is_blank(src[cursor:body_decs[j][0]]):
                block.append((body_decs[j][2], body_decs[j][3]))
                cursor = body_decs[j][1]; j += 1
            # walk backward for meta decorators before the HTTP one
            k, bcursor = i - 1, start
            while k >= 0 and gap_is_blank(src[body_decs[k][1]:bcursor]) \
                    and body_decs[k][2] not in HTTP_DECORATORS:
                if body_decs[k][2] in META_DECORATORS:
                    block.insert(0, (body_decs[k][2], body_decs[k][3]))
                bcursor = body_decs[k][0]; k -= 1
            handler_meta = {n: a for n, a in block if n in META_DECORATORS}
            sub_paths = string_args(args) or [""]
            for ctrl in ctrl_paths:
                for sub in sub_paths:
                    full = "/api/" + "/".join(
                        p.strip("/") for p in (ctrl, sub) if p.strip("/"))
                    if full != "/api/":
                        full = full.rstrip("/")
                    routes.append({
                        "method": HTTP_DECORATORS[name], "path": full,
                        "class_meta": class_meta, "handler_meta": handler_meta,
                        "file": rel, "controller": cname,
                    })
            i = j
    for r in routes:
        for meta in (r["class_meta"], r["handler_meta"]):
            for name, args in meta.items():
                for v in string_args(args):
                    if v.startswith("UNRESOLVED:"):
                        unresolved.append((r["file"], name, v))
    return routes, unresolved


def merge(route):
    c, h = route["class_meta"], route["handler_meta"]

    def over(name):
        return h.get(name, c.get(name))

    def strs(name):
        args = over(name)
        return string_args(args) if args is not None else []

    features = []
    for meta in (c, h):
        if "RequiresFeature" in meta:
            vals = string_args(meta["RequiresFeature"])
            if vals:
                features.append((vals[0], vals[1:]))
    limit = None
    if over("RequiresLimit") is not None:
        args = over("RequiresLimit")
        vals = string_args(args)
        nums = re.findall(r",\s*(-?\d+)\s*$", args.strip())
        limit = (vals[0], int(nums[0]) if nums else 1) if vals else None
    return {
        "public": over("Public") is not None,
        "roles": strs("Roles"),
        "permissions": strs("Permissions"),
        "permissions_any": strs("PermissionsAny"),
        "own_scoped": over("OwnScoped") is not None,
        "features": features,
        "billing_areas": strs("BillingArea"),
        "revenue_write": over("RevenueWrite") is not None,
        "skip_subscription": over("SkipSubscription") is not None,
        "skip_tenant": over("SkipTenant") is not None,
        "requires_limit": limit,
    }


def rust_str(s):
    return '"' + s.replace("\\", "\\\\").replace('"', '\\"') + '"'


def rust_list(vals):
    return "&[" + ", ".join(rust_str(v) for v in vals) + "]"


def emit(routes, out_path):
    lines = [
        "//! GENERATED by tools/gen_route_meta.py from Node controller",
        "//! decorators (main 69d487c). DO NOT EDIT BY HAND — regenerate:",
        "//!   python3 tools/gen_route_meta.py --src <node-src> \\",
        "//!     --routes-csv <inventory/routes.csv> \\",
        "//!     --out crates/ecomate-api/src/guard/route_meta_table.rs",
        "//!",
        "//! Merge semantics mirror the Node guards: handler overrides",
        "//! class (getAllAndOverride); RequiresFeature unions both levels.",
        "",
        "use super::metadata::{RouteMeta, RouteMetaEntry};",
        "",
        "/// Every tenant-api route with its decorator metadata.",
        "pub static ROUTE_META_TABLE: &[RouteMetaEntry] = &[",
    ]
    for r in routes:
        m = merge(r)
        feats = "&[" + ", ".join(
            f"({rust_str(f)}, {rust_list(deps)})" for f, deps in m["features"]
        ) + "]"
        limit = ("Some((%s, %d))" % (rust_str(m["requires_limit"][0]),
                                     m["requires_limit"][1])
                 if m["requires_limit"] else "None")
        lines.append(
            "    RouteMetaEntry { method: %s, path: %s, meta: RouteMeta {"
            " public: %s, roles: %s, permissions: %s, permissions_any: %s,"
            " own_scoped: %s, features: %s, billing_areas: %s,"
            " revenue_write: %s, skip_subscription: %s, skip_tenant: %s,"
            " requires_limit: %s } },"
            % (rust_str(r["method"]), rust_str(r["path"]),
               str(m["public"]).lower(), rust_list(m["roles"]),
               rust_list(m["permissions"]), rust_list(m["permissions_any"]),
               str(m["own_scoped"]).lower(), feats,
               rust_list(m["billing_areas"]),
               str(m["revenue_write"]).lower(),
               str(m["skip_subscription"]).lower(),
               str(m["skip_tenant"]).lower(), limit))
    lines += ["];", ""]
    with open(out_path, "w") as fh:
        fh.write("\n".join(lines))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", required=True)
    ap.add_argument("--routes-csv")
    ap.add_argument("--out", required=True)
    a = ap.parse_args()
    routes, unresolved = [], []
    for root, _, files in os.walk(a.src):
        for f in sorted(files):
            if f.endswith(".controller.ts"):
                p = os.path.join(root, f)
                r, u = parse_file(p, os.path.relpath(p, a.src))
                routes += r; unresolved += u
    routes.sort(key=lambda r: (r["path"], r["method"]))
    # Nest registers duplicate method+path once (first wins at runtime
    # for the known GET /api/gateways/:code duplicate); keep all rows
    # but report duplicates.
    seen, dups = {}, []
    for r in routes:
        key = (r["method"], r["path"])
        if key in seen:
            dups.append((key, seen[key]["file"], r["file"]))
        else:
            seen[key] = r
    print(f"routes={len(routes)} unique={len(seen)} duplicates={len(dups)}")
    for d in dups:
        print("DUP", d)
    for u in sorted(set(unresolved)):
        print("UNRESOLVED", u)
    if a.routes_csv:
        inv = [r for r in csv.DictReader(open(a.routes_csv))
               if r["service"] == "tenant-api"]
        inv_keys = {(r["method"], r["path"]) for r in inv}
        gen_keys = {(r["method"], r["path"]) for r in routes}
        print(f"inventory={len(inv)} inventory_unique={len(inv_keys)} "
              f"gen_not_in_inventory={len(gen_keys - inv_keys)} "
              f"inventory_not_generated={len(inv_keys - gen_keys)}")
        for k in sorted(gen_keys - inv_keys)[:20]:
            print("GEN_ONLY", k)
        for k in sorted(inv_keys - gen_keys)[:20]:
            print("INV_ONLY", k)
    emit(routes, a.out)
    print(f"wrote {a.out}")


if __name__ == "__main__":
    main()
