import { useState, useEffect } from 'react'
import { UnsavedChangesGuard } from '@/components/unsaved-changes-guard'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { systemSettingsApi } from '../storage-api'
import { orderStatusApi, visibleStatuses } from '@/features/order-statuses/api'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { Card, CardContent, CardDescription, CardHeader } from '@/components/ui/card'
import { Radio, Save } from 'lucide-react'
import { EcoMateLoader } from '@/assets/ecomate-loader'
import { Separator } from '@/components/ui/separator'
import { TrackingTabs } from './tracking-nav'
import {
  TrackingAssignmentsCard,
  TrackingDraftsProvider,
  TrackingGroupsCard,
  useTrackingDrafts,
} from './tracking-groups-card'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { ProviderHeader, PurchaseTimingFields } from './tracking-ui'
import { OrderSourcePolicy } from './order-source-policy'
import { PageInfo } from '@/components/page-info'
import { useEntitlementsStore } from '@/stores/entitlements-store'

// Google Ads pre-purchase conversion labels, one tenant setting per
// event (tracking_google_ads_label_*). These are NOT the Purchase
// label: EcoMate sends Purchase itself, and a pre-purchase field
// holding a copy of the Purchase label is dropped server-side.
// Blank = that event has no Google Ads conversion (inert).
export const GOOGLE_ADS_LABEL_FIELDS = [
  { event: 'page_view', label: 'Page View', key: 'tracking_google_ads_label_page_view' },
  { event: 'view_content', label: 'View Content', key: 'tracking_google_ads_label_view_content' },
  { event: 'add_to_cart', label: 'Add to Cart', key: 'tracking_google_ads_label_add_to_cart' },
  { event: 'initiate_checkout', label: 'Initiate Checkout', key: 'tracking_google_ads_label_initiate_checkout' },
  { event: 'add_payment_info', label: 'Add Payment Info', key: 'tracking_google_ads_label_add_payment_info' },
  { event: 'search', label: 'Search', key: 'tracking_google_ads_label_search' },
] as const

export function TrackingSettings() {
  return (
    <TrackingDraftsProvider>
      <TrackingSettingsInner />
    </TrackingDraftsProvider>
  )
}

function TrackingSettingsInner() {
  const groupDrafts = useTrackingDrafts()
  const queryClient = useQueryClient()
  const { data: settings, isLoading } = useQuery({
    queryKey: ['system-settings'],
    queryFn: () => systemSettingsApi.getAll().then(r => r.data),
  })

  const { data: statusList } = useQuery({
    queryKey: ['order-statuses'],
    queryFn: () => orderStatusApi.list().then(r => visibleStatuses(r.data)),
    staleTime: 300000,
  })

  const [metaEnabled, setMetaEnabled] = useState(false)
  const [tiktokEnabled, setTiktokEnabled] = useState(false)
  const [metaPurchaseMode, setMetaPurchaseMode] = useState('validated')
  const [metaValidatedStatus, setMetaValidatedStatus] = useState('Confirmed')
  const [tiktokPurchaseMode, setTiktokPurchaseMode] = useState('validated')
  const [tiktokValidatedStatus, setTiktokValidatedStatus] = useState('Confirmed')
  const [relayEnabled, setRelayEnabled] = useState(false)
  const [ga4Enabled, setGa4Enabled] = useState(false)
  const [consentRequired, setConsentRequired] = useState(false)
  const [clarityEnabled, setClarityEnabled] = useState(false)
  const [googleAdsLabels, setGoogleAdsLabels] = useState<Record<string, string>>({})
  // Paid-feature gating: every provider is a separate Tracking feature
  // (Meta/TikTok/GA4/Clarity). Fail closed — a platform the plan does
  // not include is hidden entirely, including while entitlements load
  // (the tenant-scoped cache already knows entitled tenants).
  const showMeta = useEntitlementsStore((s) => s.hasFeature('integration_meta'))
  const showTiktok = useEntitlementsStore((s) => s.hasFeature('integration_tiktok'))
  const showGa4 = useEntitlementsStore((s) => s.hasFeature('integration_ga4'))
  const showClarity = useEntitlementsStore((s) => s.hasFeature('integration_clarity'))
  const showGoogleAds = useEntitlementsStore((s) => s.hasFeature('integration_google_ads'))
  const firstProviderTab = showMeta
    ? 'meta'
    : showTiktok
      ? 'tiktok'
      : showGa4
        ? 'ga4'
        : showGoogleAds
          ? 'google-ads'
          : 'clarity'

  useEffect(() => {
    if (settings) {
      setMetaEnabled(settings.tracking_meta_enabled === 'true')
      setMetaPurchaseMode(settings.tracking_meta_purchase_mode || 'validated')
      setMetaValidatedStatus(settings.tracking_meta_validated_status || 'Confirmed')
      setTiktokEnabled(settings.tracking_tiktok_enabled === 'true')
      setTiktokPurchaseMode(settings.tracking_tiktok_purchase_mode || 'validated')
      setTiktokValidatedStatus(settings.tracking_tiktok_validated_status || 'Confirmed')
      setRelayEnabled(settings.tracking_relay_enabled === 'true')
      setGa4Enabled(settings.tracking_ga4_enabled === 'true')
      setConsentRequired(settings.tracking_consent_required === 'true')
      setClarityEnabled(settings.tracking_clarity_enabled === 'true')
      setGoogleAdsLabels(
        Object.fromEntries(
          GOOGLE_ADS_LABEL_FIELDS.map((f) => [f.key, settings[f.key] || '']),
        ),
      )
    }
  }, [settings])

  const isDirty = groupDrafts.dirty || (!!settings && (
    metaEnabled !== (settings.tracking_meta_enabled === 'true') ||
    metaPurchaseMode !== (settings.tracking_meta_purchase_mode || 'validated') ||
    metaValidatedStatus !== (settings.tracking_meta_validated_status || 'Confirmed') ||
    tiktokEnabled !== (settings.tracking_tiktok_enabled === 'true') ||
    tiktokPurchaseMode !== (settings.tracking_tiktok_purchase_mode || 'validated') ||
    tiktokValidatedStatus !== (settings.tracking_tiktok_validated_status || 'Confirmed') ||
    relayEnabled !== (settings.tracking_relay_enabled === 'true') ||
    ga4Enabled !== (settings.tracking_ga4_enabled === 'true') ||
    consentRequired !== (settings.tracking_consent_required === 'true') ||
    clarityEnabled !== (settings.tracking_clarity_enabled === 'true') ||
    GOOGLE_ADS_LABEL_FIELDS.some((f) => (googleAdsLabels[f.key] || '') !== (settings[f.key] || ''))
  ))

  const setMut = useMutation({
    mutationFn: ({ key, value }: { key: string; value: string }) => systemSettingsApi.set(key, value),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['system-settings'] }),
  })

  const handleSave = async () => {
    if (showMeta && metaPurchaseMode === 'validated' && !metaValidatedStatus) {
      toast.error('Please select a trigger status for Meta Purchase event');
      return;
    }
    if (showTiktok && tiktokPurchaseMode === 'validated' && !tiktokValidatedStatus) {
      toast.error('Please select a trigger status for TikTok Purchase event');
      return;
    }
    if (showGoogleAds) {
      for (const field of GOOGLE_ADS_LABEL_FIELDS) {
        const value = (googleAdsLabels[field.key] || '').trim()
        if (value && !/^[A-Za-z0-9_-]{1,128}$/.test(value)) {
          toast.error(`Enter a valid Google Ads ${field.label} conversion label`);
          return;
        }
        // The Purchase label must never sit in a pre-purchase field
        // (the server drops it anyway; say so instead of saving junk).
        const purchaseLabel = (settings?.tracking_google_ads_conversion_label || '').trim()
        if (value && purchaseLabel && value === purchaseLabel) {
          toast.error(`The Google Ads ${field.label} label must not be the Purchase conversion label`);
          return;
        }
      }
    }
    const updates = [
      { key: 'tracking_meta_enabled', value: String(metaEnabled) },
      { key: 'tracking_meta_purchase_mode', value: metaPurchaseMode },
      { key: 'tracking_meta_validated_status', value: metaValidatedStatus },
      { key: 'tracking_tiktok_enabled', value: String(tiktokEnabled) },
      { key: 'tracking_tiktok_purchase_mode', value: tiktokPurchaseMode },
      { key: 'tracking_tiktok_validated_status', value: tiktokValidatedStatus },
      { key: 'tracking_relay_enabled', value: String(relayEnabled) },
      { key: 'tracking_ga4_enabled', value: String(ga4Enabled) },
      { key: 'tracking_consent_required', value: String(consentRequired) },
      { key: 'tracking_clarity_enabled', value: String(clarityEnabled) },
      ...GOOGLE_ADS_LABEL_FIELDS.map((f) => ({
        key: f.key,
        value: (googleAdsLabels[f.key] || '').trim(),
      })),
    ]

    const entitledUpdates = updates.filter((u) => {
      if (u.key.startsWith('tracking_meta_')) return showMeta
      if (u.key.startsWith('tracking_tiktok_')) return showTiktok
      if (u.key.startsWith('tracking_ga4_')) return showGa4
      if (u.key.startsWith('tracking_clarity_')) return showClarity
      if (u.key.startsWith('tracking_google_ads_')) return showGoogleAds
      return true
    })

    // One Save for the whole page (X1): group/assignment drafts
    // flush FIRST; if they cannot save (empty Pixel ID, limit),
    // nothing claims success and the draft stays on screen.
    try {
      await groupDrafts.flush()
    } catch (e: any) {
      toast.error(
        e?.response?.data?.message || e?.message || 'Failed to save tracking groups',
      )
      return
    }
    Promise.all(entitledUpdates.map(u => setMut.mutateAsync(u)))
      .then(() => toast.success('Tracking settings saved successfully'))
      .catch(() => toast.error('Failed to save some settings'))
  }

  if (isLoading) return <div className='flex items-center justify-center min-h-[400px]'><EcoMateLoader size='lg' /></div>

  return (
    <div className='space-y-6 w-full pb-8'>
      <UnsavedChangesGuard isDirty={isDirty} />
      <div className='flex items-center gap-1.5'>
        <h2 className='text-2xl font-bold tracking-tight'>Tracking Configuration</h2>
        <PageInfo text="Configure Meta (Facebook) Conversions API and TikTok Events API for server-side event tracking." />
      </div>
      <TrackingTabs />
      <OrderSourcePolicy />
      <Separator className='my-6' />

      {/* Tracking pipeline relay — global kill switch for every provider. */}
      <Card className='overflow-hidden border-none shadow-md bg-gradient-to-br from-background to-muted/20'>
        <CardContent className='flex items-center justify-between gap-4 py-4'>
          <div className='min-w-0'>
            <div className='flex items-center gap-2 font-medium'>
              <Radio className='h-4 w-4 shrink-0 text-primary' />
              Tracking Pipeline (Relay)
            </div>
            <p className='mt-0.5 text-xs text-muted-foreground'>
              When OFF, events are captured but <span className='font-medium'>not sent</span> to any provider.
            </p>
          </div>
          <Switch checked={relayEnabled} onCheckedChange={setRelayEnabled} aria-label='Tracking pipeline relay enabled' />
        </CardContent>
      </Card>

      {/* Consent banner — default OFF. When ON, the storefront shows a
          consent banner and loads no tracking script until the shopper
          accepts. Applies to every provider below. */}
      <Card className='overflow-hidden border-none shadow-md bg-gradient-to-br from-background to-muted/20'>
        <CardContent className='flex items-center justify-between gap-4 py-4'>
          <div className='min-w-0'>
            <div className='flex items-center gap-2 font-medium'>
              <Radio className='h-4 w-4 shrink-0 text-primary' />
              Consent banner
            </div>
            <p className='mt-0.5 text-xs text-muted-foreground'>
              When ON, shoppers see a consent banner on the EcoMate Website and no tracking script loads until they accept. When OFF, tracking loads as configured with no banner.
            </p>
          </div>
          <Switch checked={consentRequired} onCheckedChange={setConsentRequired} aria-label='Consent banner enabled' />
        </CardContent>
      </Card>

      {/* Provider navigation — one provider's configuration visible at a time. */}
      <Tabs defaultValue={firstProviderTab} className='w-full'>
        <TabsList className='grid w-full grid-cols-2 sm:w-auto sm:min-w-[30rem] sm:grid-cols-5' aria-label='Tracking providers'>
          {showMeta && (
            <TabsTrigger value='meta' className='gap-2'>
              <span className={metaEnabled ? 'h-1.5 w-1.5 rounded-full bg-emerald-500' : 'h-1.5 w-1.5 rounded-full bg-muted-foreground/40'} aria-hidden />
              Meta
            </TabsTrigger>
          )}
          {showTiktok && (
            <TabsTrigger value='tiktok' className='gap-2'>
              <span className={tiktokEnabled ? 'h-1.5 w-1.5 rounded-full bg-emerald-500' : 'h-1.5 w-1.5 rounded-full bg-muted-foreground/40'} aria-hidden />
              TikTok
            </TabsTrigger>
          )}
          {showGa4 && (
            <TabsTrigger value='ga4' className='gap-2'>
              <span className={ga4Enabled ? 'h-1.5 w-1.5 rounded-full bg-emerald-500' : 'h-1.5 w-1.5 rounded-full bg-muted-foreground/40'} aria-hidden />
              GA4
            </TabsTrigger>
          )}
          {showGoogleAds && (
            <TabsTrigger value='google-ads' className='gap-2'>
              <span className={GOOGLE_ADS_LABEL_FIELDS.some((f) => (googleAdsLabels[f.key] || '').trim()) ? 'h-1.5 w-1.5 rounded-full bg-emerald-500' : 'h-1.5 w-1.5 rounded-full bg-muted-foreground/40'} aria-hidden />
              Google Ads
            </TabsTrigger>
          )}
          {showClarity && (
            <TabsTrigger value='clarity' className='gap-2'>
              <span className={clarityEnabled ? 'h-1.5 w-1.5 rounded-full bg-emerald-500' : 'h-1.5 w-1.5 rounded-full bg-muted-foreground/40'} aria-hidden />
              Clarity
            </TabsTrigger>
          )}
        </TabsList>

        <TabsContent value='meta' className='mt-6 space-y-6'>
          {/* Provider-level Meta delivery settings — always visible. These apply
              to every Meta destination: tracking_meta_enabled,
              tracking_meta_purchase_mode, tracking_meta_validated_status.
              No per-destination purchase mode. The old single-pixel
              "Legacy Meta Configuration" section was removed (Boss
              2026-12-16); pixels are configured as destinations below. */}
          <Card className='overflow-hidden border-none shadow-md bg-gradient-to-br from-background to-muted/20'>
            <CardHeader className='pb-4'>
              <ProviderHeader title='Meta (Facebook)' enabled={metaEnabled} onToggle={setMetaEnabled} />
              <CardDescription>
                Delivery settings apply to every Meta destination.
              </CardDescription>
            </CardHeader>
            <CardContent className={metaEnabled ? '' : 'opacity-50 pointer-events-none'}>
              <PurchaseTimingFields
                idPrefix='meta'
                mode={metaPurchaseMode}
                onModeChange={(v) => { setMetaPurchaseMode(v); if (v === 'instant') setMetaValidatedStatus(''); }}
                status={metaValidatedStatus}
                onStatusChange={setMetaValidatedStatus}
                statusList={statusList}
              />
            </CardContent>
          </Card>

          <TrackingGroupsCard platform='meta' />

        </TabsContent>

        {/* TikTok — purchase timing + centralized groups. */}
        <TabsContent value='tiktok' className='mt-6 space-y-6'>
          <Card className='overflow-hidden border-none shadow-md bg-gradient-to-br from-background to-muted/20'>
            <CardHeader className='pb-4'>
              <ProviderHeader title='TikTok Events API' enabled={tiktokEnabled} onToggle={setTiktokEnabled} />
              <CardDescription>
                Server-side event tracking via TikTok Events API.
              </CardDescription>
            </CardHeader>
            <CardContent className={tiktokEnabled ? 'space-y-6' : 'space-y-6 opacity-50 pointer-events-none'}>
              <PurchaseTimingFields
                idPrefix='tiktok'
                mode={tiktokPurchaseMode}
                onModeChange={(v) => { setTiktokPurchaseMode(v); if (v === 'instant') setTiktokValidatedStatus(''); }}
                status={tiktokValidatedStatus}
                onStatusChange={setTiktokValidatedStatus}
                statusList={statusList}
              />
            </CardContent>
          </Card>
          <TrackingGroupsCard platform='tiktok' />
        </TabsContent>

        {/* GA4 — tenant-configured. Browser tracking is flat; server-side
            events are an opt-in toggle inside this feature (metered). */}
        {showGa4 && (
        <TabsContent value='ga4' className='mt-6 space-y-6'>
          <Card className='overflow-hidden border-none shadow-md bg-gradient-to-br from-background to-muted/20'>
            <CardHeader className='pb-4'>
              <ProviderHeader title='Google Analytics 4 (GA4)' enabled={ga4Enabled} onToggle={setGa4Enabled} />
              <CardDescription>
                EcoMate Website traffic and sales in Google Analytics. Separate from Google Ads tracking.
              </CardDescription>
            </CardHeader>
          </Card>
          <TrackingGroupsCard platform='ga4' />
        </TabsContent>
        )}

        {/* Google Ads — per-event PRE-PURCHASE conversion labels only.
            No on/off flag exists server-side: entitled + a configured
            conversion id is the enabled state, and each label below
            independently enables its event's site beacon. The
            Purchase conversion label is separate and EcoMate-sent;
            it is never entered or fired here. */}
        {showGoogleAds && (
        <TabsContent value='google-ads' className='mt-6 space-y-6'>
          <Card className='overflow-hidden border-none shadow-md bg-gradient-to-br from-background to-muted/20'>
            <CardHeader className='pb-4'>
              <h3 className='text-xl leading-none font-semibold'>Google Ads</h3>
              <CardDescription>
                Pre-purchase conversion labels, one per event. Leave a field
                empty to keep that event off. Do not paste the Purchase
                conversion label here — EcoMate sends Purchase itself.
              </CardDescription>
            </CardHeader>
            <CardContent className='space-y-4'>
              <div className='grid gap-4 sm:grid-cols-2'>
                {GOOGLE_ADS_LABEL_FIELDS.map((field) => (
                  <div key={field.key} className='space-y-2'>
                    <Label htmlFor={`google-ads-label-${field.event}`}>
                      {field.label} conversion label
                    </Label>
                    <Input
                      id={`google-ads-label-${field.event}`}
                      value={googleAdsLabels[field.key] || ''}
                      onChange={e => setGoogleAdsLabels((prev) => ({ ...prev, [field.key]: e.target.value }))}
                      placeholder='Conversion label'
                      className='bg-background/50'
                    />
                  </div>
                ))}
              </div>
              <p className='text-xs text-muted-foreground'>
                Google Ads → Goals → Conversions: create one conversion action
                per event and paste its label (the part after the slash in the
                event snippet) into the matching field.
              </p>
            </CardContent>
          </Card>
        </TabsContent>
        )}

        {/* Microsoft Clarity — browser-only heatmaps and session replay. */}
        {showClarity && (
        <TabsContent value='clarity' className='mt-6 space-y-6'>
          <Card className='overflow-hidden border-none shadow-md bg-gradient-to-br from-background to-muted/20'>
            <CardHeader className='pb-4'>
              <ProviderHeader title='Microsoft Clarity' enabled={clarityEnabled} onToggle={setClarityEnabled} />
              <CardDescription>
                Heatmaps and session recordings on the EcoMate Website.
              </CardDescription>
            </CardHeader>
          </Card>
          <TrackingGroupsCard platform='clarity' />
        </TabsContent>
        )}
      </Tabs>

      <TrackingAssignmentsCard />

      <div className='sticky bottom-4 flex items-center justify-between gap-4 p-4 bg-muted/80 backdrop-blur rounded-lg border border-dashed border-muted-foreground/20 shadow-lg'>
        <div className='text-sm text-muted-foreground'>
          Changes will take effect immediately. Tracked events include PageView, AddToCart, Purchase, and more.
        </div>
        <Button onClick={handleSave} size='lg' className='px-8 shadow-lg shadow-primary/20 transition-all hover:scale-[1.02]' disabled={setMut.isPending || groupDrafts.saving}>
          {setMut.isPending || groupDrafts.saving ? <EcoMateLoader size='sm' className='mr-2 text-white dark:text-white' /> : <Save className='h-4 w-4 mr-2' />}
          Save Changes
        </Button>
      </div>
    </div>
  )
}
