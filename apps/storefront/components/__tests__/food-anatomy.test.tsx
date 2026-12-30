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

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/lib/api/auth", () => ({ getMe: vi.fn().mockResolvedValue(null) }));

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
  it("mangolover card: inline Save pill, weight line, Add to Cart, flush, no Classic blue", () => {
    const { container } = render(
      <StorefrontConfigProvider initialConfig={CONFIG}>
        <AuthProvider><CartProvider><WishlistProvider>
          <ProductCard product={foodProduct} variant="food" />
        </WishlistProvider></CartProvider></AuthProvider>
      </StorefrontConfigProvider>,
    );
    expect(screen.getByText(/Save ৳250/)).toBeDefined();
    expect(screen.getByText("১ কেজি")).toBeDefined();
    expect(screen.getByText("Add to Cart")).toBeDefined();
    expect(container.innerHTML).toContain("text-[#f26b4f]");
    expect(container.innerHTML).not.toContain("shadow-");
    expect(container.querySelector('[data-card-variant="food"]')).not.toBeNull();
    expect(container.innerHTML).not.toContain("text-brand-blue");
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
  it("light footer: amber headings, giant brand, contact, no grey/blue skin text", () => {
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
    expect(screen.getByText("01700000000")).toBeDefined();
    expect(container.innerHTML).toContain("bg-[#f6f6f6]");
    expect(container.innerHTML).not.toContain("bg-[#2a1205]");
    expect(container.innerHTML).not.toContain("text-gray-");
    expect(container.innerHTML).not.toContain("brand-blue");
    // EcoMate attribution uses the Food tone: black/55 text and
    // logo fill, never the Classic grey or EcoMate blue skin.
    expect(container.innerHTML).toContain("text-black/55");
    expect(container.innerHTML.toLowerCase()).not.toContain("#1446cb");
  });
});
