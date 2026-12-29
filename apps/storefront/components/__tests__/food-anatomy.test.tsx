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
  it("save pill in taka, weight chip, Bangla CTA, no Classic blue price", () => {
    const { container } = render(
      <StorefrontConfigProvider initialConfig={CONFIG}>
        <AuthProvider><CartProvider><WishlistProvider>
          <ProductCard product={foodProduct} variant="food" />
        </WishlistProvider></CartProvider></AuthProvider>
      </StorefrontConfigProvider>,
    );
    expect(screen.getByText("৳250 ছাড়")).toBeDefined();
    expect(screen.getByText("১ কেজি")).toBeDefined();
    expect(screen.getByText("কার্টে যোগ করুন")).toBeDefined();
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
  it("cream links + amber contact pill on brown, no grey/blue skin text", () => {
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
    expect(container.innerHTML).not.toContain("text-gray-");
    expect(container.innerHTML).not.toContain("brand-blue");
  });
});
