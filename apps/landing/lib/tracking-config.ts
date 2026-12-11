/**
 * EcoMate's own tracking config (Boss, 2026-12-09): browser-safe ids
 * from GET /public/tracking-config (console Settings → Tracking / Ad
 * tracking). Server-side fetch, never throws — an unreachable API or
 * an unconfigured platform yields nulls and no script is rendered.
 * Tagged 'tracking-config' so the cache purge revalidates it.
 */
export interface OwnTrackingBrowserConfig {
  ga4MeasurementId: string | null;
  clarityProjectId: string | null;
  googleAdsConversionId: string | null;
  googleAdsSignupLabel: string | null;
  googleAdsLeadLabel: string | null;
  metaPixelId: string | null;
  tiktokPixelId: string | null;
  /** Consent banner switch (console Settings → Tracking). Default false. */
  consentRequired: boolean;
}

export const EMPTY_TRACKING_CONFIG: OwnTrackingBrowserConfig = {
  ga4MeasurementId: null,
  clarityProjectId: null,
  googleAdsConversionId: null,
  googleAdsSignupLabel: null,
  googleAdsLeadLabel: null,
  metaPixelId: null,
  tiktokPixelId: null,
  consentRequired: false,
};

function platformApiBase(): string {
  const configured = (
    process.env.PLATFORM_API_URL || 'http://localhost:4100/api'
  ).replace(/\/+$/, '');
  return configured.endsWith('/api') ? configured : `${configured}/api`;
}

function asId(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

export async function fetchTrackingConfig(): Promise<OwnTrackingBrowserConfig> {
  try {
    const response = await fetch(
      `${platformApiBase()}/public/tracking-config`,
      {
        next: { revalidate: 300, tags: ['tracking-config'] },
        signal: AbortSignal.timeout(5_000),
      },
    );
    if (!response.ok) return EMPTY_TRACKING_CONFIG;
    const data: unknown = await response.json();
    if (typeof data !== 'object' || data === null) {
      return EMPTY_TRACKING_CONFIG;
    }
    const record = data as Record<string, unknown>;
    return {
      ga4MeasurementId: asId(record.ga4MeasurementId),
      clarityProjectId: asId(record.clarityProjectId),
      googleAdsConversionId: asId(record.googleAdsConversionId),
      googleAdsSignupLabel: asId(record.googleAdsSignupLabel),
      googleAdsLeadLabel: asId(record.googleAdsLeadLabel),
      metaPixelId: asId(record.metaPixelId),
      tiktokPixelId: asId(record.tiktokPixelId),
      consentRequired: record.consentRequired === true,
    };
  } catch {
    return EMPTY_TRACKING_CONFIG;
  }
}
