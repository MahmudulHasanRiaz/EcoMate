#!/usr/bin/env node
/**
 * Builder budget gate (S4, blocking). Research thresholds
 * (storefront-builder-2026): first-load JS <= 200 KB compressed
 * per route (ratchet -> 150), CSS <= 50 KB, section-variant
 * chunk <= 30 KB JS, Lighthouse mobile perf >= 80 (asserted in
 * .lighthouserc.builder.js). Fail = template/section cannot
 * publish; this script is the CI half of that gate.
 *
 * Modes:
 *   node check-builder-budget.mjs
 *     Source checks (no build): variant source gzip caps,
 *     only-used-variant leak checks (builder renderer reachable
 *     only via dynamic import; editor code absent from the
 *     storefront), Anek Bangla only.
 *   node check-builder-budget.mjs --next-dir apps/storefront/.next
 *     + build checks: home route JS/CSS gzip from the Next app
 *     build manifest against the 200 KB / 50 KB caps.
 *   --max-js-kb / --max-css-kb override caps (negative tests).
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const args = process.argv.slice(2);
const argValue = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const MAX_JS = Number(argValue("--max-js-kb") ?? 200) * 1024;
const MAX_CSS = Number(argValue("--max-css-kb") ?? 50) * 1024;
const MAX_VARIANT_JS = 30 * 1024;
let failed = false;
const fail = (msg) => { console.error(`FAIL ${msg}`); failed = true; };
const gzipKiB = (path) => gzipSync(readFileSync(path)).length / 1024;

// ── Source checks ─────────────────────────────────────────────
const builderDir = join(root, "components/design-templates/builder");
let variantJs = 0;
let variantCss = 0;
for (const file of readdirSync(builderDir)) {
  const path = join(builderDir, file);
  const kib = gzipKiB(path);
  console.log(`builder source ${file}: ${kib.toFixed(2)} KiB gzip`);
  if (file.endsWith(".css")) variantCss += kib * 1024;
  else variantJs += kib * 1024;
  if (/Hind Siliguri/.test(readFileSync(path, "utf8"))) {
    fail(`${file}: Hind Siliguri is banned (Anek Bangla only)`);
  }
}
const schemaKiB = gzipKiB(join(root, "lib/design-templates/builder-schema.ts"));
console.log(`builder schema: ${schemaKiB.toFixed(2)} KiB gzip`);
variantJs += schemaKiB * 1024;
console.log(
  `builder variant chunk (source proxy): JS ${(variantJs / 1024).toFixed(2)} KiB ` +
  `(cap ${MAX_VARIANT_JS / 1024}), CSS ${(variantCss / 1024).toFixed(2)} KiB (cap ${MAX_CSS / 1024})`,
);
if (variantJs > MAX_VARIANT_JS) fail("variant JS over 30 KB cap");
if (variantCss > MAX_CSS) fail("variant CSS over 50 KB cap");

// Only-used-variant leak checks: the renderer must be reached
// through next/dynamic (Classic downloads zero builder bytes),
// and editor code must never enter the storefront bundle.
const home = readFileSync(join(root, "app/(main)/page.tsx"), "utf8");
if (!/nextDynamic\(\s*\(\) => import\("@\/components\/design-templates\/builder\/SectionRenderer"\)/.test(home)) {
  fail("home must dynamic-import SectionRenderer (only-used-variant rule)");
}
if (/from "@\/components\/design-templates\/builder\//.test(home)) {
  fail("home statically imports builder code (Classic leak)");
}
const grepTree = (dir, pattern) => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) grepTree(path, pattern);
    else if (/\.(tsx?|css)$/.test(entry.name) && pattern.test(readFileSync(path, "utf8"))) {
      fail(`${path.slice(root.length)}: editor code in storefront`);
    }
  }
};
const EDITOR_LEAK = /theme-editor|ThemeEditor|template-gallery|TemplateGallery|template-releases|puck-editor|editor-adapter|@puckeditor/;
grepTree(join(root, "components"), EDITOR_LEAK);
grepTree(join(root, "app"), EDITOR_LEAK);
grepTree(join(root, "lib"), EDITOR_LEAK);

// ── Build checks (route JS/CSS caps) ──────────────────────────
const nextDir = argValue("--next-dir");
if (nextDir) {
  const manifestPath = join(nextDir, "app-build-manifest.json");
  // Next 16 Turbopack emits no app-build-manifest.json; fall back to
  // build-manifest.json rootMainFiles (every-route first load) as the
  // home-route proxy, same caps. Exit 2 only if neither exists.
  if (!existsSync(manifestPath)) {
    const buildManifestPath = join(nextDir, "build-manifest.json");
    if (!existsSync(buildManifestPath)) {
      console.error(`check-builder-budget: no app-build-manifest.json or build-manifest.json in ${nextDir}`);
      process.exit(2);
    }
    const rootFiles = JSON.parse(readFileSync(buildManifestPath, "utf8")).rootMainFiles ?? [];
    let js = 0;
    let css = 0;
    for (const file of new Set(rootFiles)) {
      const path = join(nextDir, file);
      if (!existsSync(path)) continue;
      const size = gzipSync(readFileSync(path)).length;
      if (file.endsWith(".css")) css += size;
      else if (file.endsWith(".js")) js += size;
    }
    console.log(
      `route rootMainFiles (Turbopack fallback, every-route first load): JS ${(js / 1024).toFixed(1)} KiB gzip (cap ${MAX_JS / 1024}), ` +
      `CSS ${(css / 1024).toFixed(1)} KiB gzip (cap ${MAX_CSS / 1024})`,
    );
    if (js > MAX_JS) fail(`rootMainFiles JS over ${MAX_JS / 1024} KB cap`);
    if (css > MAX_CSS) fail(`rootMainFiles CSS over ${MAX_CSS / 1024} KB cap`);
  } else {
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const pages = manifest.pages ?? {};
  // Home + PLP + category are the builder routes; checkout is
  // token-only and bounded by check-perf-budget.mjs instead.
  const routes = Object.keys(pages).filter((r) =>
    /\/(page|products\/page|category\/\[slug\]\/page)$/.test(r) || r === "/page");
  if (!routes.length) {
    console.error("check-builder-budget: no builder routes in manifest");
    process.exit(2);
  }
  for (const route of routes) {
    const files = [...new Set(pages[route])];
    let js = 0;
    let css = 0;
    for (const file of files) {
      const path = join(nextDir, file);
      if (!existsSync(path)) continue;
      const size = gzipSync(readFileSync(path)).length;
      if (file.endsWith(".css")) css += size;
      else if (file.endsWith(".js")) js += size;
    }
    console.log(
      `route ${route}: JS ${(js / 1024).toFixed(1)} KiB gzip (cap ${MAX_JS / 1024}), ` +
      `CSS ${(css / 1024).toFixed(1)} KiB gzip (cap ${MAX_CSS / 1024})`,
    );
    if (js > MAX_JS) fail(`${route} JS over ${MAX_JS / 1024} KB cap`);
    if (css > MAX_CSS) fail(`${route} CSS over ${MAX_CSS / 1024} KB cap`);
  }
  }
}

if (failed) {
  console.error("builder budget FAIL — publish blocked");
  process.exit(1);
}
console.log("builder budget OK");
