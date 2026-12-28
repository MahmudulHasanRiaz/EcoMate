/**
 * TemplateRelease console logic (T3/S6). The server re-validates
 * every rule; this mirror only decides whether the Publish
 * button exists at all — no passing budget report reference
 * within the manifest caps, no button (template plan §2.1).
 */

export type ReleaseStatus = 'DRAFT' | 'PUBLISHED' | 'DEPRECATED';

export interface TemplateRelease {
  templateId: string;
  version: string;
  name: { en: string; bn: string };
  niche: string;
  palette: { primary: string; accent: string; text: string; bg: string };
  radiusPx: number;
  density: string;
  fontFamily: string;
  previewRequired: true;
  checkoutVariant: null;
  budgetCapsKiBGzip: { deltaJs: number; deltaCss: number };
  status: ReleaseStatus;
  publishedAt: string | null;
  publishedBy: string | null;
  budgetReportRef: string | null;
  deltaJsKiBGzip: number | null;
  deltaCssKiBGzip: number | null;
}

export interface PublishInput {
  budgetReportRef: string;
  deltaJsKiBGzip: string;
  deltaCssKiBGzip: string;
}

/** Publish button exists only with a report ref + in-cap deltas. */
export function canPublish(
  release: Pick<TemplateRelease, 'budgetCapsKiBGzip'>,
  input: PublishInput,
): boolean {
  const ref = input.budgetReportRef.trim();
  if (!ref || ref.length > 200 || /[<>"']/.test(ref)) return false;
  const js = Number(input.deltaJsKiBGzip);
  const css = Number(input.deltaCssKiBGzip);
  if (input.deltaJsKiBGzip.trim() === '' || input.deltaCssKiBGzip.trim() === '') {
    return false;
  }
  return (
    Number.isFinite(js) && js >= 0 && js <= release.budgetCapsKiBGzip.deltaJs &&
    Number.isFinite(css) && css >= 0 && css <= release.budgetCapsKiBGzip.deltaCss
  );
}
