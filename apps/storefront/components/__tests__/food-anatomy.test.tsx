import React from "react";
import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { StorefrontConfigProvider } from "@/context/StorefrontConfigContext";
import { AuthProvider } from "@/context/AuthContext";
import { CartProvider } from "@/context/CartContext";
import { WishlistProvider } from "@/context/WishlistContext";
import type { StorefrontConfig } from "@/lib/api/storefront-config";
import ProductCard from "../ProductCard";
import FoodFooter from "../design-templates/builder/FoodFooter";
import { HeroVariant, CategoryVariant, ProductRailVariant, BannerVariant, foodRailHeading, foodHeroHeading } from "../design-templates/builder/Variants";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/lib/api/auth", () => ({ getMe: vi.fn().mockResolvedValue(null) }));
vi.mock("@/lib/api/products-server", () => ({
  getCategoriesServer: vi.fn().mockResolvedValue([
    { id: "c1", slug: "uncategorized", name: "Uncategorized" },
    { id: "c2", slug: "jaggery", name: "Jaggery গুড়" },
  ]),
}));

const CONFIG = {
  currency: { code: "BDT", symbol: "৳" },
  delivery: { charge: 0, freeDeliveryMin: 0 },
  features: {}, order: { whatsapp: "", callNumber: "" },
  social: { whatsapp: "" }, store: { phone: "" }, planFeatures: [],
} as unknown as StorefrontConfig;

const foodProduct = {
  id: "p1", name: "সুন্দরবনের খাঁটি মধু", slug: "honey",
  price: 950, originalPrice: 1200, saveAmount: 250,
  image: "/a.jpg", images: ["/a.jpg"], type: "simple",
  stock: 10, availabilityMode: "MANAGED_STOCK", variantLabel: "১ কেজি",
} as any;

describe("A3 food card anatomy", () => {
  it("Space card: inline Save pill, Add to Cart, flush, no Classic blue", () => {
    const { container } = render(
      <StorefrontConfigProvider initialConfig={CONFIG}>
        <AuthProvider><CartProvider><WishlistProvider>
          <ProductCard product={foodProduct} variant="food" />
        </WishlistProvider></CartProvider></AuthProvider>
      </StorefrontConfigProvider>,
    );
    expect(screen.getByText(/Save ৳250/)).toBeDefined();
    expect(screen.queryByText("১ কেজি")).toBeNull();
    expect(screen.getByText("Add to Cart")).toBeDefined();
    expect(container.querySelector(".price-row .price")).not.toBeNull();
    expect(container.querySelector(".price-row .save")).not.toBeNull();
    expect(container.innerHTML).not.toContain("shadow-");
    expect(container.querySelector('[data-card-variant="food"]')).not.toBeNull();
    expect(container.innerHTML).not.toContain("text-brand-blue");
  });

  it("imageless food product shows empty .ph, no placeholder/template image", () => {
    const { container } = render(
      <StorefrontConfigProvider initialConfig={CONFIG}>
        <AuthProvider><CartProvider><WishlistProvider>
          <ProductCard product={{ ...foodProduct, name: "ঝোলা গুড়", image: undefined, images: [] }} variant="food" />
        </WishlistProvider></CartProvider></AuthProvider>
      </StorefrontConfigProvider>,
    );
    expect(container.querySelector(".ph img")).toBeNull();
  });

  it("classic card unchanged: percent save + ADD TO CART", () => {
    render(
      <StorefrontConfigProvider initialConfig={CONFIG}>
        <AuthProvider><CartProvider><WishlistProvider>
          <ProductCard product={foodProduct} />
        </WishlistProvider></CartProvider></AuthProvider>
      </StorefrontConfigProvider>,
    );
    expect(screen.getByText(/Save 21%/)).toBeDefined();
    expect(screen.getByText("ADD TO CART")).toBeDefined();
  });
});

describe("A3 food footer anatomy", () => {
  it("Space footer: amber headings, giant brand, no contact leak, no grey/blue skin text", () => {
    const config = {
      store: { name: "Food Lover", phone: "01700000000", address: "ঢাকা", email: "" },
      social: { facebook: "https://facebook.com/x", instagram: "", youtube: "", whatsapp: "01700000000" },
      footer: { description: "খাঁটি খাবার" },
      menu: { footer: { groups: [{ id: "g1", title: "সাহায্য", items: [{ id: "i1", label: "ডেলিভারি", url: "/delivery" }] }] } },
      systems: [], branding: {}, _mediaMeta: undefined,
    } as unknown as StorefrontConfig;
    const { container } = render(<FoodFooter config={config} />);
    expect(container.querySelector('[data-footer-variant="food"]')).not.toBeNull();
    expect(screen.getByText("ডেলিভারি")).toBeDefined();
    expect(screen.queryByText("01700000000")).toBeNull();
    expect(container.querySelector(".food-space .foot-bg")).not.toBeNull();
    expect(container.innerHTML).not.toContain("bg-[#2a1205]");
    expect(container.innerHTML).not.toContain("text-gray-");
    expect(container.innerHTML).not.toContain("brand-blue");
    expect(container.innerHTML.toLowerCase()).not.toContain("#1446cb");
  });
});

describe("Food hero/categories old-document heal", () => {
  it("empty hero settings render template heading, not nothing", () => {
    const { container } = render(<HeroVariant section={{ type: "hero", variant: "timeline", settings: {} } as any} config={{}} templateId="food" />);
    // Space hero H1 with hard line break, mobile + desktop.
    const h1s = container.querySelectorAll("h1");
    expect(h1s).toHaveLength(2);
    h1s.forEach((h) => expect(h.textContent).toBe("খেজুরেরখাঁটি গুড়"));
  });

  it("category row heading defaults and Uncategorized is hidden", async () => {
    const el = await CategoryVariant({ section: { type: "category", variant: "snap-row", settings: {} } as any, templateId: "food" });
    render(<>{el}</>);
    expect(screen.getByText("আমাদের ক্যাটাগরিসমূহ")).toBeDefined();
    expect(screen.getByText("Jaggery গুড়")).toBeDefined();
    expect(screen.queryByText("Uncategorized")).toBeNull();
    // Imageless known Food category uses the shipped Space
    // category tile (preset asset, not a product image).
    expect(document.querySelector('img')?.getAttribute("src") || "").toContain("cat-jaggery");
  });

  it("stale preset hero/banner heal to Space preset; merchant text wins", () => {
    expect(foodHeroHeading("খাঁটি খাবার, সরাসরি আপনার ঘরে")).toBe("খেজুরের\nখাঁটি গুড়");
    expect(foodHeroHeading("আমার নিজের হেডিং")).toBe("আমার নিজের হেডিং");
    const { container } = render(
      <BannerVariant section={{ type: "banner", variant: "full-bleed", settings: { heading: "সরাসরি উৎস থেকে, মাঝখানে কেউ নেই", href: "/products" } } as any} />,
    );
    expect(screen.getByText(/PURE/)).toBeDefined();
    expect(container.querySelector('source[media="(max-width:767px)"]')?.getAttribute("srcSet"))
      .toContain("banner-ghee-m.webp");
    expect(screen.getByText(/খাঁটি ঘি/)).toBeDefined();
    // Space highlights PURE GHEE whole, not only GHEE.
    expect(container.querySelector(".banner .txt h2 .hl")?.textContent).toBe("PURE GHEE");
  });

  it("old English rail headings heal; See More on newly added", () => {
    expect(foodRailHeading("Newly Added")).toBe("NEWLY ADDED-আমাদের নতুন পণ্য");
    render(
      <StorefrontConfigProvider initialConfig={CONFIG}>
        <AuthProvider><CartProvider><WishlistProvider>
          <ProductRailVariant section={{ type: "product-rail", variant: "food-grid", settings: { heading: "Newly Added", source: "new_arrivals" } } as any} products={[foodProduct]} templateId="food" />
        </WishlistProvider></CartProvider></AuthProvider>
      </StorefrontConfigProvider>,
    );
    expect(screen.getByText("See More")).toBeDefined();
    expect(screen.queryByText("সব দেখুন →")).toBeNull();
  });
});

describe("Food CSS must not hijack Tailwind checkout grids", () => {
  it("no .food-space .grid selector; product grid is .food-grid", async () => {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const css = readFileSync(
      join(__dirname, "../design-templates/builder/food-space.css"), "utf8",
    );
    // Regression: `.food-space .grid{grid-template-columns:repeat(2,1fr)}`
    // out-specified Tailwind's `.grid`, forcing every checkout grid
    // (main/contact/delivery) into 2 columns on mobile — district and
    // address squeezed side by side, summary beside the form.
    expect(css).not.toMatch(/\.food-space \.grid(?=[\s{.,:])/);
    expect(css).toContain(".food-space .food-grid{");
    const checkout = readFileSync(
      join(__dirname, "../../app/(main)/checkout/page.tsx"), "utf8",
    );
    expect(checkout).toContain("grid grid-cols-1 lg:grid-cols-12");
    expect(checkout).toContain("grid grid-cols-1 md:grid-cols-2");
  });
});
