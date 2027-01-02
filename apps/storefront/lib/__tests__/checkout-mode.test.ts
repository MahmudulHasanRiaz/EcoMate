import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkoutModeFromDocument } from "../design-templates/checkout-style";

describe("checkout mode (theme setting)", () => {
  it("Food defaults to theme popup, others to Classic page", () => {
    expect(checkoutModeFromDocument({ templateId: "food" })).toBe("popup");
    expect(checkoutModeFromDocument({ templateId: "classic" })).toBe("page");
    expect(checkoutModeFromDocument(null)).toBe("page");
  });
  it("merchant choice wins; popup only for templates with a popup design", () => {
    expect(checkoutModeFromDocument({
      templateId: "food", checkout: { settings: { mode: "page" } },
    })).toBe("page");
    expect(checkoutModeFromDocument({
      templateId: "food", checkout: { settings: { mode: "popup" } },
    })).toBe("popup");
    expect(checkoutModeFromDocument({
      templateId: "classic", checkout: { settings: { mode: "popup" } },
    })).toBe("page");
  });
  it("page and popup share the one checkout engine hook", () => {
    const page = readFileSync(
      join(__dirname, "../../app/(main)/checkout/page.tsx"), "utf8");
    const popup = readFileSync(
      join(__dirname, "../../components/checkout/FoodCheckoutPopup.tsx"), "utf8");
    expect(page).toContain("useCheckoutEngine()");
    expect(popup).toContain("useCheckoutEngine()");
    expect(popup).toContain("Place Order");
    // No forked order creation in the popup presentation.
    expect(popup).not.toContain("createOrder");
  });
});

describe("popup confirmation + Classic checkout wrap", () => {
  it("popup shows placed confirmation, host closes on checkout navigation", () => {
    const popup = readFileSync(
      join(__dirname, "../../components/checkout/FoodCheckoutPopup.tsx"), "utf8");
    expect(popup).toContain("isRedirectingToThankYou");
    expect(popup).toContain("Order placed successfully");
    expect(popup).toContain('pathname?.startsWith("/checkout")');
  });
  it("Classic checkout renders outside the food-space reset", () => {
    const layout = readFileSync(
      join(__dirname, "../../app/(main)/layout.tsx"), "utf8");
    const wrap = readFileSync(
      join(__dirname, "../../components/HideOnCheckout.tsx"), "utf8");
    expect(layout).toContain("FoodSpaceWrap");
    expect(wrap).toContain('pathname.startsWith("/checkout")');
    expect(wrap).toContain('className="food-space"');
  });
});

describe("district/thana side by side on mobile, all checkout", () => {
  it("Classic page, Food popup and landing forms use 2-column rows", () => {
    const page = readFileSync(join(__dirname, "../../app/(main)/checkout/page.tsx"), "utf8");
    expect(page).toContain('grid grid-cols-2 gap-3 md:gap-4');
    expect(page).toContain('col-span-2');
    const popup = readFileSync(join(__dirname, "../../components/checkout/FoodCheckoutPopup.tsx"), "utf8");
    expect(popup).toContain("co-grid co-grid-2");
    const landing = readFileSync(join(__dirname, "../../components/landing/TemplateRenderer.tsx"), "utf8");
    expect(landing).toContain("frow frow-district");
    expect(landing).toContain('grid grid-cols-2 gap-3');
  });
});
