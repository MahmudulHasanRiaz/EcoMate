import nextDynamic from "next/dynamic";
import { getStorefrontConfigServer } from "@/lib/api/storefront-config-server";
import { resolveThemeDocument } from "@/lib/design-templates/theme-doc-server";
import CartClient from "./CartClient";

// Page-document composition (A2): cart page sections wrap the
// engine cart core. No document / engine-only composition
// renders the core exactly as before.
const PageSectionRenderer = nextDynamic(() =>
  import("@/components/design-templates/builder/SectionRenderer")
    .then((m) => m.PageSectionRenderer),
);

export default async function CartPage({
  searchParams,
}: {
  searchParams?: Promise<{ theme_preview?: string }>;
}) {
  const previewToken = (await searchParams?.catch(() => null))?.theme_preview;
  const config = await getStorefrontConfigServer().catch(() => null);
  const doc = await resolveThemeDocument(config, previewToken);
  return (
    <PageSectionRenderer doc={doc} config={config} page="cart">
      <CartClient />
    </PageSectionRenderer>
  );
}
