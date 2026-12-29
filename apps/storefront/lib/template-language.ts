"use client";

import { useEffect, useState } from "react";

/**
 * The Food template chrome is Bangla-first (header/footer labels are
 * Bangla by design), while the shared engine pages (account, wishlist)
 * are English. Mixing both on one surface breaks the one-language rule,
 * so engine pages ask which template is rendering and label themselves
 * in that template's language. The layout stamps the active template on
 * <html data-template="..."> (the same hook globals.css scopes Food
 * rules with); anything else is the English Classic surface.
 */
export type TemplateLanguage = "en" | "bn";

export function templateLanguageFromDocument(
  doc: Pick<Document, "documentElement"> | undefined,
): TemplateLanguage {
  return doc?.documentElement?.dataset?.template === "food" ? "bn" : "en";
}

export function useTemplateLanguage(): TemplateLanguage {
  const [language, setLanguage] = useState<TemplateLanguage>("en");
  useEffect(() => {
    setLanguage(templateLanguageFromDocument(document));
  }, []);
  return language;
}
