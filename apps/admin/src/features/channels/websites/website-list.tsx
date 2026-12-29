import { useQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { ExternalLink, Globe, Settings } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import { Pill } from '../channel-pages'
import { useAuthStore } from '@/stores/auth-store'
import {
  canManageWebsites, pendingCustomDomain, subdomainHost, visitHost,
  websitesApi, type WebsiteStatus,
} from './api'
import {
  AddWebsiteButton, DowngradeChoice, WebsiteRowMenu,
} from './website-lifecycle'

const STATUS: Record<WebsiteStatus, { label: string; tone: 'g' | 'r' | 'a' | 'n' }> = {
  ACTIVE: { label: 'Active', tone: 'g' },
  DISABLED: { label: 'Disabled', tone: 'n' },
  DELETED: { label: 'Deleted', tone: 'r' },
  PENDING_PAYMENT: { label: 'Pending payment', tone: 'a' },
}

/** Sales Channels → EcoMate Website: one row per website,
 *  domain + status, settings icon opens that website's settings. */
export function EcoMateWebsiteList() {
  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ['websites'],
    queryFn: websitesApi.list,
  })
  const websites = (data ?? []).filter((w) => w.status !== 'DELETED')
  const role = useAuthStore((st) => st.auth.user?.role)
  const manager = canManageWebsites(role)
  const {
    data: entitlement, isError: entitlementError,
    refetch: refetchEntitlement,
  } = useQuery({
    queryKey: ['website-entitlement'],
    queryFn: websitesApi.entitlement,
    enabled: manager,
    retry: 1,
  })
  const lifecycle = manager && entitlement?.enabled === true

  return (
    <Card className='mb-3 rounded-[4px] bg-gradient-to-br from-primary/10 via-background to-background shadow-none'>
      <CardContent className='p-0'>
        <div className='flex items-center gap-2 border-b px-3 py-2'>
          <Globe className='h-4 w-4 text-primary-ink' />
          <h2 className='text-[13px] font-extrabold'>EcoMate Website</h2>
          <span className='text-xs font-semibold text-muted-foreground'>
            {isLoading ? <Skeleton className='inline-block h-3 w-6 align-middle' /> : websites.length}
          </span>
          {lifecycle && entitlement && (
            <span className='ml-auto'>
              <AddWebsiteButton entitlement={entitlement} />
            </span>
          )}
          {manager && entitlementError && !entitlement && (
            <span className='ml-auto'>
              <Button size='sm' variant='outline'
                className='h-8 rounded-[4px]'
                onClick={() => refetchEntitlement()}>Retry</Button>
            </span>
          )}
        </div>
        {lifecycle && entitlement && (
          <DowngradeChoice entitlement={entitlement} websites={websites} />
        )}
        {isLoading && (
          <div className='space-y-2 p-4' aria-label='Loading'>
            <Skeleton className='h-9 w-full rounded-[4px]' />
          </div>
        )}
        {isError && !data && (
          <div className='flex items-center justify-center gap-2 p-4'>
            <Button size='sm' variant='outline' className='h-8 rounded-[4px]'
              onClick={() => refetch()}>Retry</Button>
          </div>
        )}
        {websites.map((w) => {
          const status = STATUS[w.status]
          const visit = w.status === 'ACTIVE'
            ? visitHost(w, window.location.hostname) : null
          const sub = subdomainHost(w)
          const pendingDomain = pendingCustomDomain(w)
          return (
            <div key={w.id}
              className='flex min-h-[52px] flex-wrap items-center gap-2.5 border-b px-3 py-2 last:border-0 hover:bg-muted/40'>
              <span className='flex h-[34px] w-[34px] items-center justify-center rounded-[4px] bg-primary/10 text-primary-ink'>
                <Globe className='h-5 w-5' />
              </span>
              <span className='min-w-0 flex-1'>
                <span className='block truncate text-sm font-bold'>
                  {w.name || w.slug}
                  {w.isDefault && (
                    <span className='ml-2 align-middle'><Pill tone='n'>Default</Pill></span>
                  )}
                </span>
                <span className='block truncate text-xs text-muted-foreground'>
                  {[w.domain, sub && sub !== w.domain ? sub : null]
                    .filter(Boolean).join(' · ') || '—'}
                </span>
              </span>
              <Pill tone={status.tone}>{status.label}</Pill>
              {pendingDomain && <Pill tone='a'>Domain pending</Pill>}
              {visit && (
                <Button size='sm' variant='outline' className='h-8 rounded-[4px]' asChild>
                  <a href={`https://${visit}`} target='_blank' rel='noreferrer'>
                    <ExternalLink className='mr-1 h-3.5 w-3.5' />Visit
                  </a>
                </Button>
              )}
              <Button size='sm' variant='outline' className='h-8 w-8 rounded-[4px] p-0'
                asChild title='Settings' aria-label='Settings'>
                <Link to='/op/channels/website' search={{ website: w.id } as any}>
                  <Settings className='h-4 w-4' />
                </Link>
              </Button>
              {lifecycle && (
                <WebsiteRowMenu website={w}
                  canDelete={!(w.isDefault && websites.length > 1)} />
              )}
            </div>
          )
        })}
        {!isLoading && !isError && !websites.length && (
          <p className='p-6 text-center text-[13px] font-semibold text-muted-foreground'>—</p>
        )}
      </CardContent>
    </Card>
  )
}
