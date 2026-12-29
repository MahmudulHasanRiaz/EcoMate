// Generates per-theme static routes (method A) and the dynamic-registry
// comparison route (method C). Generated files are gitignored build input.
//
//   node scripts/generate-routes.mjs                 # all themes in src/themes
//   SPIKE_THEME_GROUP=aurora,bazaar node scripts/generate-routes.mjs
//                                                     # method B: one deployment
//                                                     # builds only its group
import { readdirSync, readFileSync, rmSync, mkdirSync, writeFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const themesDir = join(root, "src/themes");
const all = readdirSync(themesDir, { withFileTypes: true })
  .filter((d) => d.isDirectory() && existsSync(join(themesDir, d.name, "manifest.json")))
  .map((d) => JSON.parse(readFileSync(join(themesDir, d.name, "manifest.json"), "utf8")).id)
  .sort();
const group = process.env.SPIKE_THEME_GROUP?.split(",").map((s) => s.trim()).filter(Boolean);
const themes = group ? all.filter((t) => group.includes(t)) : all;
if (group && themes.length !== group.length) {
  console.error(`unknown theme in group: ${group.filter((g) => !all.includes(g)).join(",")}`);
  process.exit(1);
}

const appDir = join(root, "src/app");
rmSync(join(appDir, "theme-internal"), { recursive: true, force: true });
rmSync(join(appDir, "dyn-internal"), { recursive: true, force: true });

for (const id of themes) {
  const base = join(appDir, "theme-internal", id);
  mkdirSync(join(base, "product/[slug]"), { recursive: true });
  mkdirSync(join(base, "checkout"), { recursive: true });
  // Each generated route statically imports exactly ONE theme. Nothing here
  // references any other theme, so no other theme's byte can enter the chunk.
  writeFileSync(join(base, "page.tsx"),
    `import Home from "../../../themes/${id}/pages/Home";\nexport default function Page() { return <Home />; }\n`);
  writeFileSync(join(base, "product/[slug]/page.tsx"),
    `import Product from "../../../../../themes/${id}/pages/Product";\n` +
    `export default async function Page({ params }: { params: Promise<{ slug: string }> }) {\n` +
    `  const { slug } = await params;\n  return <Product slug={slug} />;\n}\n`);
  writeFileSync(join(base, "checkout/page.tsx"),
    `import Checkout from "../../../../themes/${id}/pages/Checkout";\nexport default function Page() { return <Checkout />; }\n`);
}

// Method C (control): ONE route, runtime dynamic-import registry over all
// themes in the build — the shape that leaked in the audit. Generated so the
// comparison uses identical theme code.
const dynDir = join(appDir, "dyn-internal");
mkdirSync(dynDir, { recursive: true });
const entries = themes.map((id) => `  "${id}": () => import("../../themes/${id}/pages/Home"),`).join("\n");
writeFileSync(join(dynDir, "page.tsx"),
  `// GENERATED comparison route (method C). Do not edit.\n` +
  `const registry: Record<string, () => Promise<{ default: React.ComponentType }>> = {\n${entries}\n};\n` +
  `export default async function Page({ searchParams }: { searchParams: Promise<{ theme?: string }> }) {\n` +
  `  const { theme } = await searchParams;\n` +
  `  const load = registry[theme ?? "aurora"] ?? registry["aurora"];\n` +
  `  const { default: Home } = await load();\n  return <Home />;\n}\n`);

console.log(`generated routes for ${themes.length} theme(s): ${themes.slice(0, 5).join(",")}${themes.length > 5 ? ",..." : ""}`);
