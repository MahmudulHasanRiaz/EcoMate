// Measures what a theme page actually ships: JS/CSS referenced by the
// prerendered HTML (script src + stylesheet/preload links), gzip bytes and
// content hashes, plus framework manifest sizes.
//   node scripts/measure.mjs <label> [themeId...]
import { readFileSync, existsSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { createHash } from "node:crypto";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const label = process.argv[2] ?? "run";
const themes = process.argv.slice(3).length ? process.argv.slice(3) : ["aurora", "bazaar"];

function refsFromHtml(html) {
  const refs = new Set();
  for (const m of html.matchAll(/(?:src|href)="\/(_next\/static\/[^"]+\.(?:js|css))"/g)) refs.add(m[1]);
  return [...refs].sort();
}
function measureHtml(path) {
  if (!existsSync(path)) return null;
  const html = readFileSync(path, "utf8");
  const files = refsFromHtml(html).map((ref) => {
    const data = readFileSync(join(root, ".next", ref.replace(/^_next\//, "")));
    return {
      ref, bytes: data.length, gzip: gzipSync(data).length,
      sha256: createHash("sha256").update(data).digest("hex").slice(0, 16),
      kind: ref.endsWith(".css") ? "css" : "js",
    };
  });
  const sum = (kind) => files.filter((f) => f.kind === kind).reduce((a, f) => a + f.gzip, 0);
  return { htmlBytes: Buffer.byteLength(html), jsGzip: sum("js"), cssGzip: sum("css"), files };
}

const out = { label, themes: {}, manifests: {} };
for (const t of themes) {
  out.themes[t] = {
    home: measureHtml(join(root, ".next/server/app/theme-internal", `${t}.html`)),
    checkout: measureHtml(join(root, ".next/server/app/theme-internal", t, "checkout.html")),
  };
}
out.dyn = measureHtml(join(root, ".next/server/app/dyn-internal.html"));
for (const name of ["build-manifest.json", "app-build-manifest.json", "react-loadable-manifest.json"]) {
  const p = join(root, ".next", name);
  out.manifests[name] = existsSync(p) ? statSync(p).size : null;
}
console.log(JSON.stringify(out, null, 2));
