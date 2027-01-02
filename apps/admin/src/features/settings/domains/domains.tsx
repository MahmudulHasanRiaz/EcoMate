import { useState } from 'react'
import { PageInfo } from '@/components/page-info'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { apiClient } from '@/lib/api-client'
import { useFeatures } from '@/context/features-provider'
import { toast } from 'sonner'
import {
  Check,
  Copy,
  Globe,
  Lock,
  Plus,
  RefreshCw,
  Trash2,
} from 'lucide-react'
import { EcoMateLoader } from '@/assets/ecomate-loader'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Skeleton } from '@/components/ui/skeleton'
import {
  CUSTOM_DOMAIN_FEATURE,
  LOCKED_MESSAGE,
  defaultDomainPurpose,
  defaultWebsiteDomainPurpose,
  domainsForWebsite,
  domainStatusMeta,
  errorMessage,
  isForbiddenError,
  isValidHostname,
  normalizeHostnameInput,
  recheckSummary,
  type AddDomainResult,
  type DnsInstructions,
  type DomainPurpose,
  type RecheckResult,
  type TenantDomain,
} from './lib'

function DnsRecordRow({
  label,
  record,
  copyKey,
  copiedKey,
  onCopy,
}: {
  label: string
  record: { name: string; value: string }
  copyKey: string
  copiedKey: string | null
  onCopy: (key: string, value: string) => void
}) {
  return (
    <div className='rounded-lg border p-3'>
      <p className='text-xs font-medium tracking-wide text-muted-foreground uppercase'>
        {label} record
      </p>
      <dl className='mt-2 space-y-1 text-sm'>
        <div className='flex items-start justify-between gap-2'>
          <dt className='shrink-0 text-muted-foreground'>Name</dt>
          <dd className='font-mono text-xs break-all text-right'>
            {record.name}
          </dd>
        </div>
        <div className='flex items-start justify-between gap-2'>
          <dt className='shrink-0 text-muted-foreground'>Value</dt>
          <dd className='flex min-w-0 items-start gap-1'>
            <span className='font-mono text-xs break-all'>{record.value}</span>
            <Button
              type='button'
              variant='ghost'
              size='icon'
              className='h-6 w-6 shrink-0'
              aria-label={`Copy ${label} value`}
              onClick={() => onCopy(copyKey, record.value)}
            >
              {copiedKey === copyKey ? (
                <Check className='h-3.5 w-3.5 text-green-600' />
              ) : (
                <Copy className='h-3.5 w-3.5' />
              )}
            </Button>
          </dd>
        </div>
      </dl>
    </div>
  )
}

function DnsInstructionsCard({
  host,
  dns,
  copiedKey,
  onCopy,
}: {
  host: string
  dns: DnsInstructions
  copiedKey: string | null
  onCopy: (key: string, value: string) => void
}) {
  const records =
    dns.records ??
    [
      ...(dns.cname ? [{ type: 'CNAME' as const, ...dns.cname }] : []),
      { type: 'TXT' as const, ...dns.txt },
    ]
  return (
    <div className='space-y-3'>
      <p className='text-sm text-muted-foreground'>
        {dns.mode === 'apex' ? (
          <>
            Root domains are optional. Add these records only if you
            explicitly want <span className='font-medium text-foreground'>{host}</span>{' '}
            itself to work; the TXT record proves ownership. If your
            provider supports ALIAS, ANAME, or CNAME flattening, that can
            satisfy the root instead of A/AAAA.
          </>
        ) : (
          <>
            Add exactly these two records at your domain provider to
            connect <span className='font-medium text-foreground'>{host}</span>:
            one CNAME routes visitors to your store, and one TXT proves
            you own the domain. No other DNS record is required.
          </>
        )}{' '}
        EcoMate checks them automatically and handles routing, TLS,
        canonical redirects, and PWA identity after verification.
      </p>
      {dns.mode === 'apex' && dns.edgeConfigured === false ? (
        <p className='text-sm text-destructive'>
          EcoMate edge addresses are not configured yet — contact support
          before adding A/AAAA records.
        </p>
      ) : null}
      <div className='grid gap-3 md:grid-cols-2'>
        {records.map((record) => (
          <DnsRecordRow
            key={`${record.type}-${record.name}-${record.value}`}
            label={record.type}
            record={record}
            copyKey={`${host}-${record.type}-${record.value}`}
            copiedKey={copiedKey}
            onCopy={onCopy}
          />
        ))}
      </div>
      <p className='text-xs text-muted-foreground'>
        Using Cloudflare proxy (orange cloud)? Keep the proxy on — EcoMate
        verifies through it. Start SSL/TLS at Flexible or Full while the
        certificate is issued, then switch to Full (Strict).
      </p>
    </div>
  )
}

export function DomainsSettings({
  websiteId,
  isDefaultWebsite = false,
}: {
  /** Scope to one EcoMate Website (Phase 5): list filtered,
   *  adds attach to it. Absent = legacy tenant-level editor. */
  websiteId?: string
  isDefaultWebsite?: boolean
} = {}) {
  const queryClient = useQueryClient()
  const { hasFeature, loading: featuresLoading } = useFeatures()
  const [featureDenied, setFeatureDenied] = useState(false)
  const [hostInput, setHostInput] = useState('')
  const [purpose, setPurpose] = useState<DomainPurpose | null>(null)
  const [busyDomainId, setBusyDomainId] = useState<string | null>(null)
  const [isAdding, setIsAdding] = useState(false)
  const [addResult, setAddResult] = useState<AddDomainResult | null>(null)
  const [recheckingId, setRecheckingId] = useState<string | null>(null)
  const [recheckResults, setRecheckResults] = useState<
    Record<string, RecheckResult>
  >({})
  const [deleteId, setDeleteId] = useState<string | null>(null)
  const [isDeleting, setIsDeleting] = useState(false)
  const [copiedKey, setCopiedKey] = useState<string | null>(null)

  // Locked when the plan lacks the feature — or when the server says so
  // (plan changed after the page loaded). The section stays visible,
  // just unusable: the tenant sees what they are missing.
  // Website-scoped editor never locks: a secondary website's
  // platform subdomain ({tenant}-{website}.<primary>) is not a
  // custom domain and claims without the custom-domain feature
  // or DNS records; the API still gates true custom domains.
  const locked =
    !websiteId &&
    !featuresLoading &&
    (!hasFeature(CUSTOM_DOMAIN_FEATURE) || featureDenied)

  const {
    data: domains,
    isLoading,
    isError,
  } = useQuery({
    queryKey: ['tenant-domains'],
    queryFn: () =>
      apiClient.get<TenantDomain[]>('/settings/domains').then((r) => r.data),
    staleTime: 30_000,
  })

  const invalidate = () =>
    queryClient.invalidateQueries({ queryKey: ['tenant-domains'] })

  const scopedDomains = websiteId
    ? domainsForWebsite(domains ?? [], websiteId, isDefaultWebsite)
    : domains
  const selectedPurpose =
    purpose ??
    (websiteId
      ? defaultWebsiteDomainPurpose(scopedDomains ?? [])
      : defaultDomainPurpose(domains ?? []))

  const handleCopy = async (key: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value)
      setCopiedKey(key)
      window.setTimeout(
        () => setCopiedKey((current) => (current === key ? null : current)),
        2000,
      )
      toast.success('Copied to clipboard')
    } catch {
      toast.error('Could not copy — select the text manually')
    }
  }

  const normalizedHost = normalizeHostnameInput(hostInput)
  const hostError =
    hostInput.trim() && !isValidHostname(normalizedHost)
      ? 'Enter a valid domain name, e.g. shop.yourstore.com'
      : null

  const handleAdd = async () => {
    const host = normalizedHost
    if (!isValidHostname(host)) return
    setIsAdding(true)
    try {
      const { data } = await apiClient.post<AddDomainResult>(
        '/settings/domains',
        websiteId
          ? { host, purpose: selectedPurpose, websiteId }
          : { host, purpose: selectedPurpose },
      )
      setAddResult(data)
      setHostInput('')
      setPurpose(null)
      await invalidate()
      await queryClient.invalidateQueries({ queryKey: ['websites'] })
      toast.success(data.dns
        ? 'Domain added — add the DNS records below to verify it'
        : 'Domain added — it is live now')
    } catch (err) {
      if (isForbiddenError(err)) setFeatureDenied(true)
      toast.error(errorMessage(err, 'Failed to add domain'))
    } finally {
      setIsAdding(false)
    }
  }

  const handleRecheck = async (domainId: string) => {
    setRecheckingId(domainId)
    try {
      const { data } = await apiClient.post<RecheckResult>(
        `/settings/domains/${domainId}/recheck`,
        {},
      )
      setRecheckResults((prev) => ({ ...prev, [domainId]: data }))
      await invalidate()
      if (data.verified) {
        // The setup card is done once the domain verifies.
        setAddResult((prev) =>
          prev?.domain.id === domainId ? null : prev,
        )
        toast.success(recheckSummary(data))
      } else {
        toast.warning(recheckSummary(data))
      }
    } catch (err) {
      if (isForbiddenError(err)) setFeatureDenied(true)
      toast.error(errorMessage(err, 'Failed to check domain'))
    } finally {
      setRecheckingId(null)
    }
  }

  const handleSetMain = async (domainId: string) => {
    setBusyDomainId(domainId)
    try {
      await apiClient.post(`/settings/domains/${domainId}/main`, {})
      await invalidate()
      toast.success('Main domain updated')
    } catch (err) {
      if (isForbiddenError(err)) setFeatureDenied(true)
      toast.error(errorMessage(err, 'Failed to set main domain'))
    } finally {
      setBusyDomainId(null)
    }
  }

  const handleSetRedirect = async (domainId: string, enabled: boolean) => {
    setBusyDomainId(domainId)
    try {
      await apiClient.patch(`/settings/domains/${domainId}/redirect`, {
        enabled,
      })
      await invalidate()
      toast.success(
        enabled ? 'Redirect to main domain enabled' : 'Redirect disabled',
      )
    } catch (err) {
      if (isForbiddenError(err)) setFeatureDenied(true)
      toast.error(errorMessage(err, 'Failed to update redirect'))
    } finally {
      setBusyDomainId(null)
    }
  }

  const handleRemove = async () => {
    if (!deleteId) return
    setIsDeleting(true)
    try {
      await apiClient.delete(`/settings/domains/${deleteId}`)
      setDeleteId(null)
      // The setup card describes the removed domain — clear it too.
      setAddResult((prev) => (prev?.domain.id === deleteId ? null : prev))
      setRecheckResults((prev) => {
        const next = { ...prev }
        delete next[deleteId]
        return next
      })
      await invalidate()
      toast.success('Domain removed')
    } catch (err) {
      if (isForbiddenError(err)) setFeatureDenied(true)
      toast.error(errorMessage(err, 'Failed to remove domain'))
    } finally {
      setIsDeleting(false)
    }
  }

  const deletingDomain = scopedDomains?.find((d) => d.id === deleteId)

  return (
    <div className='space-y-6'>
      <div>
        <h1 className='flex items-center gap-2 text-2xl font-bold tracking-tight'>Custom Domains<PageInfo text='Connect your own domain to your store — your customers see your brand, not an EcoMate subdomain.' /></h1>
      </div>

      {locked ? (
        <Card>
          <CardContent className='flex flex-col items-start gap-3 py-6 sm:flex-row sm:items-center'>
            <div className='rounded-full bg-amber-100 p-3 dark:bg-amber-900/30'>
              <Lock className='h-5 w-5 text-amber-600 dark:text-amber-400' />
            </div>
            <div className='flex-1'>
              <p className='font-medium'>Custom domains are locked</p>
              <p className='text-sm text-muted-foreground'>
                {LOCKED_MESSAGE} Your store keeps working on its EcoMate
                subdomain — upgrade to a plan that includes custom domains
                to connect your own.
              </p>
            </div>
            <Button asChild variant='outline'>
              <Link to='/mon/settings/plan'>View Plan &amp; Usage</Link>
            </Button>
          </CardContent>
        </Card>
      ) : (
        <Card>
          <CardHeader>
            <CardTitle>Add a custom domain</CardTitle>
            <CardDescription>
              Recommended: use a subdomain such as www.example.com or
              shop.example.com. Normal setup needs exactly one CNAME and
              one TXT record — nothing else. A root domain is optional,
              only if you explicitly want the root itself to work.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <div className='flex flex-col gap-3 sm:flex-row sm:items-end'>
              <div className='flex-1 space-y-1.5'>
                <Label htmlFor='domain-host'>Domain name</Label>
                <Input
                  id='domain-host'
                  type='text'
                  inputMode='url'
                  autoComplete='off'
                  autoCapitalize='none'
                  autoCorrect='off'
                  spellCheck={false}
                  placeholder='shop.yourstore.com'
                  aria-invalid={hostError ? true : undefined}
                  aria-describedby={hostError ? 'domain-host-error' : undefined}
                  value={hostInput}
                  onChange={(e) => setHostInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault()
                      void handleAdd()
                    }
                  }}
                />
                {hostError ? (
                  <p id='domain-host-error' className='text-xs text-destructive'>
                    {hostError}
                  </p>
                ) : null}
              </div>
              <div className='space-y-1.5'>
                <Label htmlFor='domain-purpose'>Use as</Label>
                <select
                  id='domain-purpose'
                  className='flex h-9 w-full rounded-md border border-input bg-transparent px-3 text-sm shadow-xs outline-none focus-visible:ring-2 focus-visible:ring-ring'
                  value={selectedPurpose}
                  onChange={(e) => setPurpose(e.target.value as DomainPurpose)}
                >
                  <option value='MAIN'>Main domain</option>
                  <option value='REDIRECT'>Redirect to main domain</option>
                  <option value='STANDARD'>Additional domain</option>
                </select>
              </div>
              <Button
                onClick={() => void handleAdd()}
                disabled={isAdding || featuresLoading || !hostInput.trim() || !!hostError}
              >
                {isAdding ? (
                  <>
                    <EcoMateLoader size='sm' className='mr-2 text-white dark:text-white' />
                    Adding…
                  </>
                ) : (
                  <>
                    <Plus className='mr-2 h-4 w-4' />
                    Add domain
                  </>
                )}
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      {addResult?.dns ? (
        <Card>
          <CardHeader>
            <CardTitle>Set up DNS for {addResult.domain.host}</CardTitle>
            <CardDescription>
              Your domain was added. Add these records, then wait — we check
              them every minute — verification completes automatically once
              ownership and routing are proven.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <DnsInstructionsCard
              host={addResult.domain.host}
              dns={addResult.dns}
              copiedKey={copiedKey}
              onCopy={(key, value) => void handleCopy(key, value)}
            />
          </CardContent>
        </Card>
      ) : null}

      <Card>
        <CardHeader>
          <CardTitle>Your domains</CardTitle>
          <CardDescription>
            Your main domain is the address customers see. Redirect domains
            send every page, including Admin, to the main domain.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {isLoading ? (
            <div className='space-y-3'>
              <Skeleton className='h-16 w-full' />
              <Skeleton className='h-16 w-full' />
            </div>
          ) : isError ? (
            <p className='py-6 text-center text-sm text-muted-foreground'>
              Could not load your domains. Please try again.
            </p>
          ) : !scopedDomains || scopedDomains.length === 0 ? (
            <p className='py-6 text-center text-sm text-muted-foreground'>
              No domains found.
            </p>
          ) : (
            <ul className='space-y-4'>
              {scopedDomains.map((domain) => {
                const meta = domainStatusMeta(domain.status)
                const recheck = recheckResults[domain.id]
                const traffic = recheck
                  ? (recheck.checks.traffic ?? recheck.checks.cname)
                  : null
                const trafficExpected = recheck?.checks.traffic
                  ? recheck.checks.traffic.expected.join(' or ')
                  : recheck?.checks.cname.expected
                const trafficFound = traffic?.found[0]
                return (
                  <li key={domain.id} className='rounded-lg border p-4'>
                    <div className='flex flex-wrap items-center gap-2'>
                      <Globe className='h-4 w-4 text-muted-foreground' />
                      <span className='font-medium break-all'>
                        {domain.host}
                      </span>
                      <Badge variant='secondary'>
                        {domain.type === 'CUSTOM' ? 'Custom' : 'Subdomain'}
                      </Badge>
                      <Badge variant={meta.variant}>{meta.label}</Badge>
                      {domain.isPrimary ? (
                        <Badge variant='default'>Main</Badge>
                      ) : domain.websiteRole === 'PRIMARY' ? (
                        <Badge variant='default'>Main</Badge>
                      ) : null}
                      {domain.role === 'REDIRECT' ? (
                        <Badge variant='secondary'>
                          Redirects to {domain.redirectToHost ?? 'main domain'}
                        </Badge>
                      ) : null}
                    </div>
                    <p className='mt-1 text-sm text-muted-foreground'>
                      {domain.type === 'SUBDOMAIN'
                        ? 'Your EcoMate address — always works, cannot be removed.'
                        : domain.status === 'VERIFIED' ||
                            domain.status === 'ACTIVE'
                          ? domain.role === 'REDIRECT'
                            ? `Verified. Every page redirects to ${domain.redirectToHost ?? 'your main domain'}.`
                            : `Verified${domain.verifiedAt ? ` on ${new Date(domain.verifiedAt).toLocaleDateString('en-US', { timeZone: 'Asia/Dhaka' })}` : ''}. Your store is live on this domain.`
                          : `Waiting for DNS verification.${domain.lastCheckedAt ? ` Last checked ${new Date(domain.lastCheckedAt).toLocaleTimeString(undefined, { timeZone: 'Asia/Dhaka' })}; EcoMate rechecks automatically.` : ''}`}
                    </p>

                    {domain.dns && !locked ? (
                      <div className='mt-4'>
                        <DnsInstructionsCard
                          host={domain.host}
                          dns={domain.dns}
                          copiedKey={copiedKey}
                          onCopy={(key, value) => void handleCopy(key, value)}
                        />
                      </div>
                    ) : null}

                    {recheck ? (
                      <div className='mt-3 rounded-lg border p-3 text-sm'>
                        <p className='font-medium'>
                          {recheck.verified
                            ? 'Verification passed'
                            : 'Verification check'}
                        </p>
                        <ul className='mt-1 space-y-1 text-muted-foreground'>
                          <li className='flex items-center gap-2'>
                            {recheck.checks.txt.ok ? (
                              <Check className='h-4 w-4 text-green-600' />
                            ) : (
                              <span className='text-destructive'>✗</span>
                            )}
                            TXT record{' '}
                            {recheck.checks.txt.ok
                              ? 'found'
                              : recheck.checks.txt.result === 'resolver-error'
                                ? 'lookup failed on our side — we keep retrying, no change needed yet'
                                : recheck.checks.txt.result === 'found'
                                  ? 'has the wrong value — compare with the record below'
                                  : 'not seen yet — we keep rechecking'}
                          </li>
                          <li className='flex items-center gap-2'>
                            {traffic?.ok ? (
                              <Check className='h-4 w-4 text-green-600' />
                            ) : (
                              <span className='text-destructive'>✗</span>
                            )}
                            Traffic record{' '}
                            {traffic?.ok
                              ? 'points to EcoMate'
                              : traffic?.result === 'resolver-error'
                                ? 'lookup failed on our side — we keep retrying, no change needed yet'
                                : trafficFound !== undefined
                                  ? `points to ${trafficFound} — expected ${trafficExpected}`
                                  : `not pointing to ${trafficExpected} yet`}
                          </li>
                        </ul>
                      </div>
                    ) : null}

                    {!locked && (domain.type === 'CUSTOM' || !domain.isPrimary) ? (
                      <div className='mt-3 flex flex-wrap gap-2'>
                        {domain.type === 'CUSTOM' ? (
                        <Button
                          variant='outline'
                          size='sm'
                          onClick={() => void handleRecheck(domain.id)}
                          disabled={recheckingId === domain.id}
                        >
                          {recheckingId === domain.id ? (
                            <>
                              <EcoMateLoader size='sm' className='mr-2' />
                              Checking…
                            </>
                          ) : (
                            <>
                              <RefreshCw className='mr-2 h-4 w-4' />
                              Check now
                            </>
                          )}
                        </Button>
                        ) : null}
                        {!domain.isPrimary &&
                        // Tenant-wide main belongs to the default
                        // EcoMate Website; a non-default website's
                        // main is chosen by the MAIN purpose on add.
                        (!websiteId || isDefaultWebsite) &&
                        (domain.type === 'SUBDOMAIN' ||
                          domain.status === 'VERIFIED' ||
                          domain.status === 'ACTIVE') ? (
                          <Button
                            variant='outline'
                            size='sm'
                            onClick={() => void handleSetMain(domain.id)}
                            disabled={busyDomainId === domain.id}
                          >
                            Make main
                          </Button>
                        ) : null}
                        {domain.type === 'CUSTOM' &&
                        !domain.isPrimary &&
                        (domain.status === 'VERIFIED' ||
                          domain.status === 'ACTIVE') ? (
                          <Button
                            variant='outline'
                            size='sm'
                            onClick={() =>
                              void handleSetRedirect(
                                domain.id,
                                domain.role !== 'REDIRECT',
                              )
                            }
                            disabled={busyDomainId === domain.id}
                          >
                            {domain.role === 'REDIRECT'
                              ? 'Stop redirect'
                              : 'Redirect to main'}
                          </Button>
                        ) : null}
                        {domain.type === 'CUSTOM' ? (
                        <Button
                          variant='outline'
                          size='sm'
                          className='text-destructive hover:text-destructive'
                          onClick={() => setDeleteId(domain.id)}
                        >
                          <Trash2 className='mr-2 h-4 w-4' />
                          Remove
                        </Button>
                        ) : null}
                      </div>
                    ) : null}
                  </li>
                )
              })}
            </ul>
          )}
        </CardContent>
      </Card>

      <AlertDialog
        open={!!deleteId}
        onOpenChange={(open) => !open && setDeleteId(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove this domain?</AlertDialogTitle>
            <AlertDialogDescription>
              {deletingDomain
                ? `${deletingDomain.host} will stop serving your store. Visitors will see an error until you point the domain elsewhere. Your EcoMate subdomain keeps working. This cannot be undone.`
                : 'This cannot be undone.'}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => void handleRemove()}
              disabled={isDeleting}
              className='bg-destructive text-destructive-foreground hover:bg-destructive/90'
            >
              {isDeleting ? (
                <>
                  <EcoMateLoader size='sm' className='mr-2 text-white dark:text-white' />
                  Removing…
                </>
              ) : (
                'Remove domain'
              )}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
