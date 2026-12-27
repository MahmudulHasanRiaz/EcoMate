#!/usr/bin/env node
/**
 * Per-template delta budget (template T4 seed). Measures the
 * template-owned source files (variant components + CSS module)
 * gzip size against the manifest caps (JS 15 KiB, CSS 10 KiB).
 * Source size is an upper bound proxy until build-manifest chunk
 * attribution lands; numbers printed are measured, never assumed.
 * Classic delta is 0 by construction (engine components).
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const caps = { jsKiB: 15, cssKiB: 10 };
let failed = false;
for (const tpl of readdirSync(join(root, "components/design-templates"))) {
  const dir = join(root, "components/design-templates", tpl);
  if (!statSync(dir).isDirectory()) continue;
  let js = 0, css = 0;
  for (const f of readdirSync(dir)) {
    const gz = gzipSync(readFileSync(join(dir, f))).length;
    if (f.endsWith(".css")) css += gz; else if (/\.(tsx?|jsx?)$/.test(f)) js += gz;
  }
  const jsKiB = js / 1024, cssKiB = css / 1024;
  console.log(`template ${tpl}: delta JS ${jsKiB.toFixed(2)} KiB gzip (cap ${caps.jsKiB}), CSS ${cssKiB.toFixed(2)} KiB gzip (cap ${caps.cssKiB})`);
  if (jsKiB > caps.jsKiB || cssKiB > caps.cssKiB) failed = true;
}
console.log("template classic: delta JS 0.00 KiB gzip, CSS 0.00 KiB gzip (engine components)");
if (failed) { console.error("template budget FAIL"); process.exit(1); }
console.log("template budget OK");
