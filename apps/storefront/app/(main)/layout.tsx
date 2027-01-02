import type { Metadata } from "next";
import Header from "@/components/Header";
import Footer from "@/components/Footer";
import BottomNav from "@/components/BottomNav";
import {
  LazyCartDrawer,
  LazyMobileMenu,
  LazyFloatingWidgets,
  LazyFoodCheckoutPopupHost,
} from "@/components/ClientChrome";
import HideOnCheckout from "@/components/HideOnCheckout";
import FlyCartLayer from "@/components/FlyCartLayer";
import { getStorefrontConfigServer } from "@/lib/api/storefront-config-server";
import { parseThemeDocument } from "@/lib/design-templates/builder-schema";

/**
 * D7 — when search-engine indexing is OFF, every page under (main)
 * carries `noindex, nofollow`. Private segments (account, checkout, …)
 * keep their own explicit noindex regardless of the flag.
 */
export async function generateMetadata(): Promise<Metadata> {
  const config = await getStorefrontConfigServer().catch(() => null);
  if (config?.searchIndexingEnabled === true) return {};
  return { robots: { index: false, follow: false } };
}

export default async function MainLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  // P5 (JS diet): Footer is a Server Component now and receives the config
  // as a prop. getStorefrontConfigServer is React-cached and the root layout
  // already fetched it for this request, so this costs no extra fetch.
  const config = await getStorefrontConfigServer();
  // Builder S2: header/footer variants from the published
  // document; absent/invalid document = classic (unchanged).
  const themeDoc = parseThemeDocument(config.themeDocument);

  const radius = themeDoc?.tokens?.radiusCardPx;
  const isFood = themeDoc?.header?.variant === "food-bar";
  return (
    <>
      {typeof radius === "number" && (
        <style>{`:root{--tpl-radius-card:${radius}px;--tpl-radius-button:${radius}px}`}</style>
      )}
      <Header variant={themeDoc?.header?.variant} settings={themeDoc?.header?.settings as any} />
      {/* FoodHeader owns the Space cart drawer + menu overlays;
          mounting the Classic ones too stacked two drawers. */}
      {!isFood && <LazyCartDrawer />}
      {!isFood && <LazyMobileMenu />}
      {/* Space main has 80px mobile bottom padding, not the
          Classic 96px dock clearance. */}
      <main className={`flex-1 ${isFood ? "pb-20 md:pb-0" : "pb-24 md:pb-0"}`}>
        {isFood ? <div className="food-space"><div className="page">{children}</div></div> : children}
      </main>
      <HideOnCheckout>
        <Footer config={config} variant={themeDoc?.footer?.variant} settings={themeDoc?.footer?.settings as any} />
      </HideOnCheckout>
      <BottomNav variant={themeDoc?.header?.variant} />
      <LazyFloatingWidgets variant={themeDoc?.header?.variant} showContactWidget={(themeDoc?.header?.settings as any)?.showContactWidget} />
      {isFood && <LazyFoodCheckoutPopupHost />}
      <FlyCartLayer />
    </>
  );
}
