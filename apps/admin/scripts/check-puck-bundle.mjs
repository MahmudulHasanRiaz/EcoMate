#!/usr/bin/env node
/** Puck shell bundle gate (plan §12): the editor shell is an
 *  admin-only lazy chunk. Source mode (no build): Puck may be
 *  imported only by puck-editor.tsx, reached only via React.lazy
 *  from theme-editor.tsx. Build mode (--dist apps/admin/dist):
 *  measure the Puck chunk gzip, fail over cap or if Puck markers
 *  leak into the entry chunk (shell must never tax sign-in). */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const args = process.argv.slice(2);
const argValue = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const MAX_PUCK_JS = Number(argValue("--max-js-kb") ?? 300) * 1024;
const MAX_PUCK_CSS = Number(argValue("--max-css-kb") ?? 60) * 1024;
let failed = false;
const fail = (msg) => { console.error(`FAIL ${msg}`); failed = true; };

// ── Source checks ─────────────────────────────────────────────
const websites = join(root, "src/features/channels/websites");
for (const file of readdirSync(websites)) {
  if (!/\.tsx?$/.test(file)) continue;
  const text = readFileSync(join(websites, file), "utf8");
  if (/@puckeditor\/core/.test(text) && file !== "puck-editor.tsx") {
    fail(`${file}: imports @puckeditor/core outside puck-editor.tsx`);
  }
}
const themeEditor = readFileSync(join(websites, "theme-editor.tsx"), "utf8");
if (!/lazy\(\(\) => import\('\.\/puck-editor'\)\)/.test(themeEditor)) {
  fail("theme-editor.tsx must React.lazy the Puck shell (code-split)");
}
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const pin = pkg.dependencies?.["@puckeditor/core"];
if (!/^\d+\.\d+\.\d+$/.test(pin ?? "")) {
  fail(`@puckeditor/core must be exact-pinned, got ${pin}`);
} else {
  console.log(`@puckeditor/core exact pin: ${pin}`);
}

// ── Build checks ──────────────────────────────────────────────
const dist = argValue("--dist");
if (dist) {
  const assets = join(dist, "assets");
  if (!existsSync(assets)) {
    console.error(`check-puck-bundle: no assets dir in ${dist}`);
    process.exit(2);
  }
  let puckJs = 0;
  let puckCss = 0;
  for (const file of readdirSync(assets)) {
    if (!/\.(js|css)$/.test(file)) continue;
    const path = join(assets, file);
    const text = readFileSync(path, "utf8");
    const isPuck = /puckeditor|header-publish/.test(text) || /puck/i.test(file);
    if (!isPuck) continue;
    const gzip = gzipSync(text).length;
    console.log(`puck chunk ${file}: ${(gzip / 1024).toFixed(1)} KiB gzip`);
    if (/^index-.*\.js$/.test(file)) {
      fail(`${file}: Puck in entry chunk — shell is not code-split`);
    }
    if (file.endsWith(".css")) puckCss += gzip;
    else puckJs += gzip;
  }
  if (puckJs === 0) fail("no Puck chunk found in admin build");
  console.log(
    `puck shell total: JS ${(puckJs / 1024).toFixed(1)} KiB gzip ` +
    `(cap ${MAX_PUCK_JS / 1024}), CSS ${(puckCss / 1024).toFixed(1)} KiB ` +
    `(cap ${MAX_PUCK_CSS / 1024})`,
  );
  if (puckJs > MAX_PUCK_JS) fail("Puck JS over cap");
  if (puckCss > MAX_PUCK_CSS) fail("Puck CSS over cap");
}

if (failed) {
  console.error("puck bundle FAIL");
  process.exit(1);
}
console.log("puck bundle OK");
