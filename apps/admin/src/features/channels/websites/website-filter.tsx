import { useQuery } from '@tanstack/react-query'
import { Globe } from 'lucide-react'
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from '@/components/ui/select'
import { websitesApi } from './api'
import { visibleWebsites } from './website-filter-logic'

export {
  showWebsiteFilter, visibleWebsites, websiteFilterParam,
} from './website-filter-logic'

/**
 * Phase 7 per-EcoMate-Website filter (orders / inbox /
 * analytics / landing). Config-gated: renders nothing until
 * the tenant actually has more than one EcoMate Website, so
 * single-website tenants see zero change. Text-less: one
 * label, no descriptions. BN via the language dictionary
 * ("All EcoMate Websites" / "EcoMate Website").
 */
export function useWebsites() {
  return useQuery({
    queryKey: ['websites'],
    queryFn: websitesApi.list,
    staleTime: 60_000,
  })
}

export function WebsiteFilterSelect({
  value,
  onChange,
  className,
}: {
  value: string
  onChange: (websiteId: string) => void
  className?: string
}) {
  const { data } = useWebsites()
  const websites = visibleWebsites(data)
  if (websites.length <= 1) return null
  return (
    <Select value={value || 'all'} onValueChange={(v) => onChange(v === 'all' ? '' : v)}>
      <SelectTrigger
        aria-label='EcoMate Website'
        title='EcoMate Website'
        className={className ?? 'h-8.5 w-[170px] rounded-[4px] border-border/60 bg-background/80 text-xs shadow-2xs focus:bg-background'}
      >
        <Globe className='mr-1 h-3.5 w-3.5 shrink-0 text-muted-foreground' />
        <SelectValue placeholder='EcoMate Website' />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value='all' className='text-xs font-medium'>
          All EcoMate Websites
        </SelectItem>
        {websites.map((w) => (
          <SelectItem key={w.id} value={w.id} className='text-xs font-medium'>
            {w.name || w.slug}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

/**
 * Landing-page assignment select: "No EcoMate Website"
 * (null = works without a website, everywhere) or one
 * website. Hidden for single-website tenants; the caller
 * must then omit websiteId from the payload entirely.
 */
export function LandingWebsiteSelect({
  value,
  onChange,
}: {
  value: string
  onChange: (websiteId: string) => void
}) {
  const { data } = useWebsites()
  const websites = visibleWebsites(data)
  if (websites.length <= 1) return null
  return (
    <Select value={value || 'none'} onValueChange={(v) => onChange(v === 'none' ? '' : v)}>
      <SelectTrigger
        aria-label='EcoMate Website'
        title='EcoMate Website'
        className='h-9 w-full rounded-[4px] text-sm'
      >
        <Globe className='mr-1 h-3.5 w-3.5 shrink-0 text-muted-foreground' />
        <SelectValue placeholder='EcoMate Website' />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value='none' className='text-xs font-medium'>
          No EcoMate Website
        </SelectItem>
        {websites.map((w) => (
          <SelectItem key={w.id} value={w.id} className='text-xs font-medium'>
            {w.name || w.slug}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}
