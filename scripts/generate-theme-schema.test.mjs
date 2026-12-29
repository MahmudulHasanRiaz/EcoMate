import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const generator = join(repoRoot, "scripts/generate-theme-schema.mjs");
const schema = JSON.parse(
  readFileSync(join(repoRoot, "packages/theme-schema/schema.json"), "utf8"),
);

test("canonical schema invariants: bounded types, one engine per sub-page", () => {
  assert.ok(schema.sections.length <= 22, "section types stay bounded");
  const types = new Set(schema.sections.map((s) => s.type));
  assert.equal(types.size, schema.sections.length, "unique section types");
  for (const page of ["product", "category", "cart"]) {
    const engines = schema.sections.filter(
      (s) => s.engine && s.pages.includes(page),
    );
    assert.deepEqual(engines.map((s) => s.type), [`${page}-main`]);
    for (const [id, doc] of Object.entries(schema.defaults)) {
      const sections = doc.pages[page].sections;
      assert.equal(sections.length, 1, `${id} ${page} default is engine-only`);
      assert.equal(sections[0].type, `${page}-main`);
    }
  }
  for (const s of schema.sections) {
    for (const page of s.pages) {
      assert.ok(
        schema.pages.some((p) => p.id === page),
        `${s.type} enabled_on unknown page ${page}`,
      );
    }
  }
});

test("generated outputs have no drift; hand-edit is detected", () => {
  execFileSync("node", [generator, "--check", "--root", repoRoot]);

  const tmp = mkdtempSync(join(tmpdir(), "theme-schema-"));
  for (const rel of [
    "packages/theme-schema",
    "apps/admin/src/features/channels/websites",
    "apps/storefront/lib/design-templates",
    "rust/crates/ecomate-domain/src/settings",
  ]) {
    cpSync(join(repoRoot, rel), join(tmp, rel), { recursive: true });
  }
  execFileSync("node", [generator, "--check", "--root", tmp]);
  const victim = join(
    tmp,
    "apps/storefront/lib/design-templates/theme-schema.generated.ts",
  );
  writeFileSync(victim, `${readFileSync(victim, "utf8")}\n// hand edit\n`);
  assert.throws(
    () => execFileSync("node", [generator, "--check", "--root", tmp]),
    "drift check must fail on a hand-edited generated file",
  );
});
