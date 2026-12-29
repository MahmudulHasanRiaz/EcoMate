import { headers } from "next/headers";
import { serverFetch } from "@/lib/api-server";
import {
  parseThemeDocument,
  type ThemeDocument,
} from "./builder-schema";

/**
 * Published theme document for this website, or the draft
 * behind a signed preview token (editor Preview on any page:
 * home/product/category/cart). Invalid/absent document = null
 * and the page renders its Classic engine path unchanged.
 * The token is verified server-side by the backend; the
 * storefront only forwards it.
 */
export async function resolveThemeDocument(
  config: { themeDocument?: unknown } | null | undefined,
  previewToken?: string | null,
): Promise<ThemeDocument | null> {
  return (await resolveThemeDocumentWithPreview(config, previewToken)).doc;
}

/**
 * Same resolution, plus whether the signed preview token actually
 * verified (draft fetched + parsed). A5 demo ghost content may
 * render ONLY when previewVerified — a bare/forged
 * ?theme_preview= unlocks nothing, and live visitors never see
 * demo content (config-truth unchanged).
 */
export async function resolveThemeDocumentWithPreview(
  config: { themeDocument?: unknown } | null | undefined,
  previewToken?: string | null,
): Promise<{ doc: ThemeDocument | null; previewVerified: boolean }> {
  let doc = parseThemeDocument(config?.themeDocument);
  let previewVerified = false;
  if (previewToken) {
    const websiteId = (await headers().catch(() => null))?.get("x-website-id");
    if (websiteId) {
      const draft = await serverFetch<{ document: unknown }>(
        `/websites/${websiteId}/theme-preview?token=${encodeURIComponent(previewToken)}`,
        { timeout: 10000 },
      ).catch(() => null);
      const parsedDraft = parseThemeDocument(draft?.document);
      if (parsedDraft) { doc = parsedDraft; previewVerified = true; }
    }
  }
  return { doc, previewVerified };
}
