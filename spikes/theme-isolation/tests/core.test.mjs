// Spike contract tests. Run: node --test tests/
// Written before the core implementation (TDD red), then made green.
import { test } from "node:test";
import assert from "node:assert/strict";

import { SettingsStore, WEBSITE_ONLY_KEYS } from "../src/core/settings.ts";
import { cacheIdentity, invalidationTags } from "../src/core/cache-identity.ts";
import {
  normalizeBdPhone,
  validateCheckout,
  createCheckout,
} from "../src/core/checkout.ts";
import { validateDocument, editorWidgets } from "../src/core/theme-doc.ts";
import { resolveHost, publicPathToThemeRoute } from "../src/core/routing.ts";
import { sectionSchema, deriveEditorFields, deriveJsonSchema } from "../src/core/schema.ts";

// ---- Website settings isolation (Boss color bug) ---------------------------

test("second site color change leaves main site unchanged (both warm orders)", () => {
  for (const warmFirst of ["main", "second"]) {
    const store = new SettingsStore();
    store.registerWebsite({ tenantId: "t1", websiteId: "main", isDefault: true });
    store.registerWebsite({ tenantId: "t1", websiteId: "second", isDefault: false });
    store.setWebsiteSetting("t1", "main", "brand_primary", "#0b3d91");
    store.setWebsiteSetting("t1", "second", "brand_primary", "#0b3d91");
    // Warm the config cache in the given order, then change only site 2.
    store.getWebsiteConfig("t1", warmFirst);
    store.getWebsiteConfig("t1", warmFirst === "main" ? "second" : "main");
    store.setWebsiteSetting("t1", "second", "brand_primary", "#d97706");
    assert.equal(store.getWebsiteConfig("t1", "main").brand_primary, "#0b3d91");
    assert.equal(store.getWebsiteConfig("t1", "second").brand_primary, "#d97706");
    // And the reverse direction.
    store.setWebsiteSetting("t1", "main", "brand_primary", "#111111");
    assert.equal(store.getWebsiteConfig("t1", "second").brand_primary, "#d97706");
  }
});

test("website-only keys never fall back to tenant-level rows", () => {
  const store = new SettingsStore();
  store.registerWebsite({ tenantId: "t1", websiteId: "main", isDefault: true });
  store.registerWebsite({ tenantId: "t1", websiteId: "second", isDefault: false });
  assert.ok(WEBSITE_ONLY_KEYS.has("brand_primary"));
  // Writing a website-only key at tenant (General) scope is rejected.
  assert.throws(() => store.setTenantSetting("t1", "brand_primary", "#ff0000"));
  // A site with no own row gets undefined, never another site's / tenant value.
  store.setWebsiteSetting("t1", "main", "brand_primary", "#0b3d91");
  assert.equal(store.getWebsiteConfig("t1", "second").brand_primary, undefined);
});

test("isDefault comes from the website record, not assumed true", () => {
  const store = new SettingsStore();
  store.registerWebsite({ tenantId: "t1", websiteId: "second", isDefault: false });
  assert.equal(store.isDefaultWebsite("t1", "second"), false);
});

// ---- Cache identity ---------------------------------------------------------

test("cache identity requires websiteId and scopes tags per website+theme", () => {
  assert.throws(() => cacheIdentity({ tenantId: "t1", themeId: "aurora", themeVersion: "1.0.0", docRevision: 3 }));
  const a = cacheIdentity({ tenantId: "t1", websiteId: "main", themeId: "aurora", themeVersion: "1.0.0", docRevision: 3 });
  const b = cacheIdentity({ tenantId: "t1", websiteId: "second", themeId: "bazaar", themeVersion: "1.0.0", docRevision: 1 });
  assert.notEqual(a.key, b.key);
  const tags = invalidationTags({ tenantId: "t1", websiteId: "second" });
  assert.ok(tags.every((t) => t.includes("second")));
  assert.ok(!tags.some((t) => t.includes("main")));
});

// ---- Checkout core (headless) ----------------------------------------------

test("Bangla-digit mobile normalizes and validates", () => {
  assert.equal(normalizeBdPhone("০১৭১২৩৪৫৬৭৮"), "01712345678");
  assert.equal(normalizeBdPhone("+880 1712-345678"), "01712345678");
  const ok = validateCheckout({ name: "করিম", phone: "০১৭১২৩৪৫৬৭৮", address: "ঢাকা" });
  assert.equal(ok.ok, true);
  const bad = validateCheckout({ name: "", phone: "123", address: "" });
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.phone);
});

test("checkout submit is core-owned: double submit = one order call", async () => {
  let calls = 0;
  const checkout = createCheckout({
    submitOrder: async (payload) => { calls++; return { orderId: "o1", idempotencyKey: payload.idempotencyKey }; },
    newIdempotencyKey: () => "key-1",
  });
  checkout.setField("name", "করিম");
  checkout.setField("phone", "০১৭১২৩৪৫৬৭৮");
  checkout.setField("address", "ঢাকা");
  const [r1, r2] = await Promise.all([checkout.submit(), checkout.submit()]);
  assert.equal(calls, 1);
  assert.equal(r1.orderId, "o1");
  assert.equal(r2.orderId, "o1");
  assert.equal(checkout.state.status, "placed");
});

// ---- Theme document / editor isolation --------------------------------------

const auroraManifest = {
  id: "aurora", version: "1.0.0",
  pages: ["home", "product", "checkout"],
  sections: [{ type: "aurora-hero", label: "Hero" }, { type: "aurora-grid", label: "Grid" }],
};
const bazaarManifest = {
  id: "bazaar", version: "1.0.0",
  pages: ["home", "product", "checkout"],
  sections: [{ type: "bazaar-rail", label: "Rail" }, { type: "bazaar-list", label: "List" }],
};

test("editor shows only the active theme's widgets", () => {
  const widgets = editorWidgets(auroraManifest);
  assert.deepEqual(widgets.map((w) => w.type), ["aurora-hero", "aurora-grid"]);
  assert.ok(!widgets.some((w) => w.type.startsWith("bazaar")));
});

test("document with another theme's section is rejected, not silently dropped", () => {
  const doc = { themeId: "aurora", pages: { home: [{ type: "bazaar-rail", settings: {} }] } };
  const result = validateDocument(doc, auroraManifest);
  assert.equal(result.ok, false);
  assert.match(result.errors.join(" "), /bazaar-rail/);
  const good = { themeId: "aurora", pages: { home: [{ type: "aurora-hero", settings: { heading: "হ্যালো" } }] } };
  assert.equal(validateDocument(good, auroraManifest).ok, true);
});

// ---- Routing: public URL -> internal theme route ----------------------------

test("public URLs rewrite to the tenant theme route, URL stays clean", () => {
  assert.equal(publicPathToThemeRoute("/", "aurora"), "/theme-internal/aurora");
  assert.equal(publicPathToThemeRoute("/products/panjabi-1", "bazaar"), "/theme-internal/bazaar/product/panjabi-1");
  assert.equal(publicPathToThemeRoute("/checkout", "aurora"), "/theme-internal/aurora/checkout");
  assert.equal(publicPathToThemeRoute("/theme-internal/aurora", "aurora"), null); // internal path not public
});

test("unknown host 404; registry down serves stale cache, else 503; disabled never from cache", () => {
  const cache = new Map([["shop.example", { tenantId: "t1", websiteId: "main", themeId: "aurora", disabled: false }]]);
  assert.equal(resolveHost("nope.example", { registry: new Map(), cache }).status, 404);
  assert.equal(resolveHost("shop.example", { registry: null, cache }).status, 200);
  assert.equal(resolveHost("other.example", { registry: null, cache }).status, 503);
  const disabledCache = new Map([["shop.example", { tenantId: "t1", websiteId: "main", themeId: "aurora", disabled: true }]]);
  assert.equal(resolveHost("shop.example", { registry: null, cache: disabledCache }).status, 404);
});

// ---- A1 schema single source (spike slice) ----------------------------------

test("one schema definition derives editor fields and JSON schema", () => {
  const def = sectionSchema("aurora-hero", {
    heading: { kind: "text", labelBn: "শিরোনাম", required: true, maxLength: 80 },
    showBadge: { kind: "boolean", labelBn: "ব্যাজ দেখান", default: true },
  });
  const fields = deriveEditorFields(def);
  assert.deepEqual(fields.map((f) => f.key), ["heading", "showBadge"]);
  const json = deriveJsonSchema(def);
  assert.equal(json.properties.heading.maxLength, 80);
  assert.deepEqual(json.required, ["heading"]);
  assert.equal(json.additionalProperties, false);
});
