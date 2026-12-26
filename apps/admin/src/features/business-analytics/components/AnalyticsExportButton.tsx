import { Download } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  analyticsRangeLabel,
  downloadAnalyticsCsv,
} from '../export-csv'
import type { AnalyticsFilters } from '../types'

/**
 * Export button for one analytics page: downloads that page's
 * already-fetched datasets (current range/filters applied).
 * Disabled until at least one dataset has loaded — absent data
 * never produces an empty file pretending to be the page.
 */
export function AnalyticsExportButton({
  page,
  filters,
  sections,
}: {
  page: string
  filters: AnalyticsFilters
  sections: Record<string, unknown>
}) {
  const hasData = Object.values(sections).some(
    (v) => v !== null && v !== undefined,
  )
  return (
    <Button
      variant='outline'
      size='sm'
      className='tap-h shrink-0 text-xs'
      disabled={!hasData}
      onClick={() =>
        downloadAnalyticsCsv(page, analyticsRangeLabel(filters), sections)
      }
    >
      <Download className='me-1 h-3.5 w-3.5' aria-hidden /> Export
    </Button>
  )
}
