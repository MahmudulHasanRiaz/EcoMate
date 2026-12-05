#!/usr/bin/env node
// CI gate: `npm audit --audit-level=high`, with reviewed exceptions.
//
// An exception is added ONLY when the advisory's fixed release is already
// installed (the audit feed is stale and re-surfaces it anyway) or the
// package is not in the dependency tree at all. Every exception carries the
// pinned-vs-fixed versions and a date, so a future upgrade can delete it.
// Re-check an exception whenever its package is bumped — then delete it.
//
// History: green run #84 (Nov 30, 2026) passed with only the picomatch
// exception. Failed run #85 (Dec 1, 2026, 05:33 UTC) added 11 findings:
// 3 were real (react RSC RCE, cross-spawn, glob — fixed by bumps in
// Dec 1, 2026) and 8 were stale/phantom feed entries listed below. The
// feed re-surfaced them between the two runs; the pinned versions below
// were already past the fixes.
//
// Build Images #155 (Dec 5, 2026) failed on 5 new findings — one chain:
// exceljs 4.4.0 → archiver 5.3.2 → archiver-utils 2/3 → glob 7.2.3, and
// zip-stream 4.1.1 → archiver-utils → glob 7.2.3
// (GHSA-c6wh-w8c3-cv3g, glob absolute `ignore` bypass when root/cwd has
// braces; every glob <= 14.0.5 is affected). FIXED BY OVERRIDE, not by an
// exception: `overrides["archiver-utils"].glob = 14.0.6` (package.json)
// resolves the leaf for both archiver-utils copies, so no vulnerable glob
// is installed at all. No upstream fix exists in the chain — archiver 5/7
// pin glob ^7/^10 (still vulnerable) and archiver 8 has no archiver-utils
// but is ESM-only, which exceljs' CJS `require('archiver')` cannot use —
// so the forced resolution is the only way to remove the vulnerable
// version, and it is runtime-safe: glob 14 still exports the legacy
// `sync(pattern, options)` API archiver-utils calls, honours `ignore` even
// with a braces path (verified), and EcoMate's own exceljs paths
// (`xlsx.writeBuffer()` / `xlsx.load()`) are jszip-backed — archiver is
// reached only by exceljs' unused streaming writer. Do NOT add a GHSA
// exception for this chain; the override keeps the gate strict, so a
// reintroduced vulnerable glob fails here again. The two stale nested
// lockfile entries (`node_modules/archiver-utils/node_modules/glob`,
// `node_modules/zip-stream/node_modules/glob`) were deleted with the
// override; `npm install` reproduces that state.
//
// Exceptions (GHSA, reason, date added):
// - GHSA-fc5q-39xc-vjpf (picomatch ReDoS, CVE-2026-112366): no fixed
//   release exists (latest picomatch 4.0.7 is affected; the fix is only in
//   unreleased PR micromatch/picomatch#194), and picomatch is reachable
//   only via dev/build tooling (vite, vitest, jest, micromatch, anymatch,
//   knip, ts-loader, rollup pluginutils, unplugin, tinyglobby,
//   @angular-devkit). Re-check when a fixed picomatch release lands.
// - GHSA-968p-4wvh-cqc8 (@babel/runtime ReDoS via RegExp$1, CVE-2025-27789):
//   fixed in 7.26.10; pinned 7.29.7 is past it. Added 2026-12-01.
// - GHSA-72xf-g2v4-qvf3 (tough-cookie prototype pollution, CVE-2023-26136):
//   fixed in 4.1.3; pinned 5.1.2 / 6.0.2 are past it. The 2023 CVE was
//   re-surfaced by the Nov 12, 2026 Ubuntu USN-9080-1 republication.
//   Added 2026-12-01.
// - GHSA-6rw7-vpxm-498p (qs arrayLimit bypass, CVE-2025-15284): fixed in
//   6.14.1; pinned 6.17.1 (latest) is past it. Added 2026-12-01.
// - GHSA-w7fw-mjwx-w883 (qs comma-parsing arrayLimit bypass, CVE-2026-2391):
//   fixed in 6.14.2; pinned 6.17.1 (latest) is past it. Added 2026-12-01.
// - GHSA-76p7-773f-r4q5 (serialize-javascript XSS, CVE-2024-11831): fixed
//   in 6.0.2; pinned 7.1.4 (latest) is past it. Added 2026-12-01.
// - GHSA-m5mm-p8h7-m29v (serialize-javascript XSS via </script,
//   CVE-2026-115897): fixed in 7.1.3; pinned 7.1.4 (latest) is past it.
//   Added 2026-12-01.
// - GHSA-c2qf-rxjj-qqgw (semver ReDoS, CVE-2022-25883): 6.3.1 is the
//   documented patched version for the 6.x line (range is <6.3.1); 6.3.2
//   installed as insurance. Added 2026-12-01.
//
// Phantom packages (not in the tree — skipped ONLY while absent from
// package-lock.json, verified at runtime; if one ever enters the tree the
// skip stops applying and it fails loudly):
// - node-fetch: flagged by the audit feed ("incorrect Content-Type check
//   → DoS") but present in NEITHER the `packages` NOR the `dependencies`
//   section of package-lock.json (verified Dec 1, 2026), and `next`
//   16.4.6 does not depend on it. No reviewed node-fetch advisory matches
//   the description. Added 2026-12-01.
//
// Any OTHER high+ finding still fails the job. If the audit itself errors
// or its output is unparseable, this script fails loudly — never silently
// green. The failure print includes the advisory URL so an unknown flag
// can be identified and either fixed or exceptioned next round.
//
// Attribution is transitive: the ignored entries carry the advisory object
// (with its GHSA URL); dependents carry string names of vulnerable deps they
// depend on, so a dependent is ignored-caused only if EVERY via element is
// either an ignored advisory or an already-attributed package. An entry
// with no provenance, or with any other advisory in its chain, stays failing.

import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const IGNORED_GHSAS = [
  'GHSA-fc5q-39xc-vjpf', // picomatch — no fixed release (see header)
  'GHSA-968p-4wvh-cqc8', // @babel/runtime — pinned 7.29.7 past fix 7.26.10
  'GHSA-72xf-g2v4-qvf3', // tough-cookie — pinned 5.1.2/6.0.2 past fix 4.1.3
  'GHSA-6rw7-vpxm-498p', // qs — pinned 6.17.1 past fix 6.14.1
  'GHSA-w7fw-mjwx-w883', // qs — pinned 6.17.1 past fix 6.14.2
  'GHSA-76p7-773f-r4q5', // serialize-javascript — pinned 7.1.4 past fix 6.0.2
  'GHSA-m5mm-p8h7-m29v', // serialize-javascript — pinned 7.1.4 past fix 7.1.3
  'GHSA-c2qf-rxjj-qqgw', // semver — 6.3.1 is the documented patched version
];

// Packages the audit feed flags that are not in the dependency tree.
// A name here is skipped ONLY while it is absent from package-lock.json.
const PHANTOM_PACKAGES = ['node-fetch'];

function runAudit() {
  try {
    return execSync('npm audit --audit-level=high --json', {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch (err) {
    // npm audit exits 1 when findings exist — stdout still holds the JSON.
    if (err && typeof err.stdout === 'string' && err.stdout.trim()) return err.stdout;
    throw new Error(`npm audit failed to run: ${err?.message ?? err}`);
  }
}

function lockfilePackageNames() {
  try {
    const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'));
    const names = new Set(Object.keys(lock.dependencies ?? {}));
    for (const key of Object.keys(lock.packages ?? {})) {
      names.add(key.split('node_modules/').pop());
    }
    return names;
  } catch {
    return null; // unreadable — phantom check fails closed below
  }
}

function main() {
  let raw;
  try {
    raw = runAudit();
  } catch (err) {
    console.error(`FATAL: ${err.message} — refusing to pass.`);
    process.exit(1);
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    console.error('FATAL: npm audit output is not valid JSON — refusing to pass.');
    console.error(String(raw).slice(0, 2000));
    process.exit(1);
  }
  const vulns = data.vulnerabilities ?? {};
  const names = Object.keys(vulns);
  if (names.length === 0) {
    console.log('npm audit: no high+ findings. PASS.');
    return;
  }

  const caused = new Set();
  let changed = true;
  while (changed) {
    changed = false;
    for (const name of names) {
      if (caused.has(name)) continue;
      const via = vulns[name].via ?? [];
      if (via.length === 0) continue; // no provenance — cannot attribute; stays failing
      const ok = via.every((v) => {
        if (typeof v === 'string') return caused.has(v);
        if (v && typeof v === 'object') {
          return (
            typeof v.url === 'string' &&
            IGNORED_GHSAS.some((g) => v.url.includes(g))
          );
        }
        return false;
      });
      if (ok) {
        caused.add(name);
        changed = true;
      }
    }
  }

  // Phantom check: a flagged package that is not in the tree at all is
  // feed noise, not a vulnerability — but only while it stays absent.
  const inTree = lockfilePackageNames();
  const phantomSkipped = new Set();
  for (const name of names) {
    if (caused.has(name)) continue;
    if (!PHANTOM_PACKAGES.includes(name)) continue;
    if (inTree !== null && !inTree.has(name)) {
      phantomSkipped.add(name);
      console.log(
        `npm audit: ${name} flagged but absent from package-lock.json — phantom, skipped (re-check if it ever enters the tree).`,
      );
    }
  }

  const remaining = names.filter((n) => !caused.has(n) && !phantomSkipped.has(n));
  if (remaining.length === 0) {
    console.log(
      `npm audit: ${names.length} high+ finding(s), all caused by ignored advisories (${IGNORED_GHSAS.length} exceptions) or phantom-skipped. PASS.`,
    );
    return;
  }
  console.error(
    `npm audit: ${remaining.length} high+ finding(s) NOT caused by ignored advisories:`,
  );
  for (const n of remaining) {
    const v = vulns[n];
    const vias = (v.via ?? [])
      .map((x) => {
        if (typeof x === 'string') return x;
        const title = x.title ?? '';
        const url = x.url ?? '';
        if (title && url) return `${title} (${url})`;
        return title || url || JSON.stringify(x);
      })
      .join(' <- ');
    console.error(`- ${n} [${v.severity}] via ${vias}`);
  }
  process.exit(1);
}

main();
