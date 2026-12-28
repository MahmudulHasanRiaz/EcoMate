/** Phase 7 website-filter pure logic (testable without UI). */
import type { EcoMateWebsite } from './api'

export function visibleWebsites(
  websites: EcoMateWebsite[] | undefined,
): EcoMateWebsite[] {
  return (websites ?? []).filter((w) => w.status !== 'DELETED')
}

export function showWebsiteFilter(
  websites: EcoMateWebsite[] | undefined,
): boolean {
  return visibleWebsites(websites).length > 1
}

/** '' = all websites (no websiteId param sent). */
export function websiteFilterParam(value: string): string | undefined {
  return value && value !== 'all' ? value : undefined
}

