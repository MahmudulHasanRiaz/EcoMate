// Merchant document = declarative JSON only. Validated against the ACTIVE
// theme's manifest; unknown/other-theme sections are rejected with a named
// error (never silently dropped, never silent Classic fallback).

export interface ThemeManifest {
  id: string;
  version: string;
  pages: string[];
  sections: { type: string; label: string }[];
}

export interface ThemeDocument {
  themeId: string;
  pages: Record<string, { type: string; settings: Record<string, unknown> }[]>;
}

// Shopify-style: the editor palette is exactly the active theme's sections.
export function editorWidgets(manifest: ThemeManifest): { type: string; label: string }[] {
  return manifest.sections.map((s) => ({ type: s.type, label: s.label }));
}

export function validateDocument(
  doc: ThemeDocument,
  manifest: ThemeManifest,
): { ok: boolean; errors: string[] } {
  const errors: string[] = [];
  if (doc.themeId !== manifest.id) {
    errors.push(`document theme "${doc.themeId}" does not match active theme "${manifest.id}"`);
  }
  const allowed = new Set(manifest.sections.map((s) => s.type));
  for (const [page, sections] of Object.entries(doc.pages)) {
    if (!manifest.pages.includes(page)) errors.push(`unknown page "${page}" for theme "${manifest.id}"`);
    for (const section of sections) {
      if (!allowed.has(section.type)) {
        errors.push(`section "${section.type}" on page "${page}" is not part of theme "${manifest.id}"`);
      }
      for (const key of Object.keys(section.settings)) {
        if (/^(customJs|customCss|customHtml|script|html)$/i.test(key)) {
          errors.push(`setting "${key}" is forbidden: merchant documents are declarative JSON, no code`);
        }
      }
    }
  }
  return { ok: errors.length === 0, errors };
}
