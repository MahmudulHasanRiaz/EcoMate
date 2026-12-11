import { useEffect, useState } from 'react'
import { useNavigate } from '@tanstack/react-router'
import { useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { EcoMateLoader } from '@/assets/ecomate-loader'
import { storesApi, DEFAULT_SYNC_SCOPE, INITIAL_SYNC_POLICY, type SyncScope, type TestConnectionResponse } from './api'
import { invalidateChannelCounts } from './hooks'
import { CapabilityNotice } from './components/capability-notice'
import { useEntitlementsStore } from '@/stores/entitlements-store'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Badge } from '@/components/ui/badge'
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter,
} from '@/components/ui/dialog'

// Each external-store provider is its own licence feature: a tenant
// only sees (and can only connect) the providers in their plan.
const PROVIDERS = [
  { slug: 'WOOCOMMERCE', label: 'WooCommerce', feature: 'admin_woocommerce_stores' },
  { slug: 'SHOPIFY', label: 'Shopify', feature: 'admin_shopify_stores' },
  { slug: 'CUSTOM', label: 'Custom (Bridge v1)', feature: 'admin_custom_stores' },
] as const

/** P9 canonical wizard steps (§11): the dialog never skips or reorders these. */
const WIZARD_STEPS = ['Details', 'Verify', 'Sync'] as const

interface Props {
  open: boolean
  onOpenChange: (open: boolean) => void
  onCreated?: (id: string) => void
}

/**
 * Connect wizard (§11): Select Platform → Provider Auth → Verify (Test
 * Connection panel: reachability, authentication, permissions, media
 * preflight, capability summary including stock fidelity and contact-check
 * exposure, duplicate-store warning) → Sync Configuration (scope checkboxes
 * + fixed `adopt_existing` policy per BR-05) → Complete (Save & Complete
 * persists scope + policy via PATCH, then navigates to the store detail).
 *
 * The middle auth step is per-provider; the dialog, steps and flow are
 * identical — only the auth fields/labels switch by platform:
 * - WooCommerce: one-click connect via wc-auth (D18) or store URL +
 *   consumer key/secret (Basic auth, manual fallback).
 * - Shopify: one-click connect via the standard OAuth authorization-code
 *   flow (D5) or shop domain + Client ID + Client Secret (Client
 *   Credentials Grant — the app and the store must share a Dev Dashboard
 *   org; webhook HMAC uses the client secret; manual fallback).
 * - Custom: bridge endpoint URL + bridge key (bearer).
 * Connection, availability and sync states stay separate (no merging).
 */
export function StoreConnectDialog({ open, onOpenChange, onCreated }: Props) {
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const features = useEntitlementsStore((s) => s.features)
  const allowedProviders = PROVIDERS.filter(
    (p) => features.includes('*') || features.includes(p.feature),
  )
  const [provider, setProvider] = useState<string>('WOOCOMMERCE')
  const [name, setName] = useState('')
  const [domain, setDomain] = useState('')
  const [consumerKey, setConsumerKey] = useState('')
  const [consumerSecret, setConsumerSecret] = useState('')
  const [probing, setProbing] = useState(false)
  const [probe, setProbe] = useState<TestConnectionResponse | null>(null)
  const [createdId, setCreatedId] = useState<string | null>(null)
  /**
   * Token trap (Shopify fix bundle, 2026-11-25): the credentials as saved
   * by Create, as a JSON string. The probe runs with the CURRENT form
   * values (override) and never writes — so a correction made after
   * Create stays unsaved unless Save & Complete persists it (see
   * handleSaveAndComplete). Compared by value, never by reference.
   */
  const [savedCredentials, setSavedCredentials] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [oauthLoading, setOauthLoading] = useState(false)
  const [scope, setScope] = useState<SyncScope>({ ...DEFAULT_SYNC_SCOPE })
  const [completing, setCompleting] = useState(false)
  const [completed, setCompleted] = useState(false)
  const [manual, setManual] = useState(false)
  // Keep the selection on an entitled provider (e.g. Shopify-only plan
  // must not default to WooCommerce).
  useEffect(() => {
    if (
      allowedProviders.length > 0 &&
      !allowedProviders.some((p) => p.slug === provider)
    ) {
      setProvider(allowedProviders[0].slug)
      setManual(allowedProviders[0].slug === 'CUSTOM')
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [features.join(','), provider])

  const reset = () => {
    setName(''); setDomain(''); setConsumerKey(''); setConsumerSecret('')
    setProbe(null); setCreatedId(null); setSavedCredentials(null)
    setScope({ ...DEFAULT_SYNC_SCOPE }); setCompleting(false); setCompleted(false); setManual(false)
  }

  /**
   * One-click connect (Boss D5/D18): fetch the provider authorize URL
   * from the backend (tenant-authenticated, per-provider gated) and
   * navigate the browser there — the merchant approves on Shopify /
   * WooCommerce and lands back on EcoMate. Manual connect below stays
   * as the fallback.
   */
  async function handleOAuthConnect() {
    if (!name.trim()) { toast.error('Store name is required'); return }
    if (!domain.trim()) {
      toast.error(provider === 'SHOPIFY' ? 'Shop domain is required' : 'Store URL is required')
      return
    }
    setOauthLoading(true)
    try {
      const { authorizeUrl } = await storesApi.oauthAuthorize(
        provider === 'SHOPIFY' ? 'shopify' : 'woocommerce',
        { shop: domain.trim(), storeUrl: domain.trim(), name: name.trim() },
      )
      if (!authorizeUrl) { toast.error('Could not start one-click connect'); return }
      window.open(authorizeUrl, '_self')
    } catch (e: any) {
      toast.error(e?.response?.data?.message ?? 'One-click connect failed — use manual connect below')
    } finally {
      setOauthLoading(false)
    }
  }

  /** Canonical step index: pre-create covers Select Platform + Provider Auth. */
  const stepIndex = completed || probe?.authenticated ? 2 : createdId ? 1 : 0
  const domainValid = provider === 'SHOPIFY'
    ? /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/i.test(domain.trim().replace(/^https?:\/\//,'').replace(/\/$/,''))
    : /^https?:\/\/[^\s/$.?#].[^\s]*$/i.test(domain.trim())
  // Bridge extensions §0: the webhook secret is mandatory for Custom —
  // EcoMate rejects unsigned order webhooks (no-secret-configured), so
  // an empty secret blocks Create exactly like Woo/Shopify secrets do.
  const manualValid = !!consumerKey.trim() && !!consumerSecret.trim()
  const canCreate = allowedProviders.length > 0 && !!name.trim() && domainValid && manualValid
  const canOAuth = allowedProviders.length > 0 && !!name.trim() && domainValid

  const credentials = () => {
    if (provider === 'SHOPIFY') {
      return {
        shop: domain.trim(),
        clientId: consumerKey,
        clientSecret: consumerSecret,
      }
    }
    if (provider === 'CUSTOM') {
      return {
        baseUrl: domain.trim(),
        bridgeKey: consumerKey,
        webhookSecret: consumerSecret,
      }
    }
    return { baseUrl: domain.trim(), consumerKey, consumerSecret }
  };

  const authCopy =
    provider === 'SHOPIFY'
      ? {
          domainLabel: 'Shop domain',
          domainPlaceholder: 'my-shop.myshopify.com',
          keyLabel: 'Client ID',
          keyPlaceholder: 'Paste client ID',
          secretLabel: 'Client Secret',
          secretPlaceholder: 'Paste client secret',
          secretHelper: null as string | null,
          note: 'Manual Shopify connect needs an app in the same Dev Dashboard organization. Stock quantities are capped and verified after each push.',
        }
      : provider === 'CUSTOM'
        ? {
            domainLabel: 'Bridge endpoint URL',
            domainPlaceholder: 'https://store.example.com',
            keyLabel: 'Bridge key',
            keyPlaceholder: 'Bearer key from the bridge manifest',
            secretLabel: 'Webhook secret',
            secretPlaceholder: 'Shared HMAC secret',
            secretHelper: "Required — order webhooks are rejected without it. Copy it from your store's EcoMate connection page.",
            note: 'The bridge reports what it supports when EcoMate tests the connection.',
          }
        : {
            domainLabel: 'Store URL',
            domainPlaceholder: 'https://shop.example.com',
            keyLabel: 'Consumer key',
            keyPlaceholder: 'ck_…',
            secretLabel: 'Consumer secret',
            secretPlaceholder: 'cs_…',
            secretHelper: null as string | null,
            note: 'Credentials are encrypted at rest and write-only — they are never returned by any read.',
          }

  async function handleCreate() {
    if (!canCreate) { toast.error('Enter a valid store name, domain and manual credentials'); return }
    setSaving(true)
    try {
      const creds = consumerKey ? credentials() : undefined
      const store = await storesApi.create({
        kind: provider as 'WOOCOMMERCE' | 'SHOPIFY' | 'CUSTOM',
        name: name.trim(),
        domain: domain.trim() || undefined,
        credentials: creds,
      })
      setCreatedId(store.id)
      setSavedCredentials(creds ? JSON.stringify(creds) : null)
      invalidateChannelCounts(queryClient, store.id)
      toast.success('Store registered — run Test Connection to verify')
      // NOTE (P9): onCreated is intentionally NOT fired here — the wizard
      // completes at Sync Configuration → Save & Complete navigates then.
    } catch (e: any) {
      // §8.10: 409 carries the reconnect-to-existing payload.
      const data = e?.response?.data
      if (e?.response?.status === 409 && data?.storeId) {
        toast.error(`Already registered as "${data.storeName}" — reconnect to the existing store instead.`, { duration: 8000 })
      } else {
        toast.error(data?.message ?? 'Connect failed')
      }
    } finally {
      setSaving(false)
    }
  }

  async function handleProbe() {
    const id = createdId
    if (!id) { toast.error('Create the store first, then test the connection'); return }
    setProbing(true)
    try {
      const result = await storesApi.testConnection(id, consumerKey ? credentials() : undefined)
      setProbe(result)
      if (result.authenticated) toast.success('Connection verified')
      else toast.warning('Reachable but not authenticated — check credentials')
    } catch (e: any) {
      toast.error(e?.response?.data?.message ?? 'Test connection failed')
    } finally {
      setProbing(false)
    }
  }

  /**
   * P9 Sync Configuration → Complete: persists the wizard scope + the fixed
   * `adopt_existing` policy (BR-05) via PATCH, then navigates to the store
   * detail. Additive — auth fields and the verify panel are untouched.
   *
   * Token trap (Shopify fix bundle, 2026-11-25): the probe runs with the
   * CURRENT form values and never writes a credential row — so if the
   * operator corrected the secret after Create and the probe passed, the
   * STORED row still holds the Create-time values and every worker job
   * would fail on them. Before the PATCH, persist the probed values via
   * rotateCredentials when they differ from what Create saved. A failed
   * persist aborts completion (completing would recreate the trap).
   */
  async function handleSaveAndComplete() {
    const id = createdId
    if (!id) { toast.error('Create the store first, then complete setup'); return }
    if (!probe?.authenticated) { toast.error('Verify the connection first — Save & Complete needs a passing probe'); return }
    setCompleting(true)
    try {
      if (consumerKey) {
        const current = JSON.stringify(credentials())
        if (current !== savedCredentials) {
          await storesApi.rotateCredentials(id, credentials())
          setSavedCredentials(current)
          toast.success('Corrected credentials saved')
        }
      }
      await storesApi.update(id, { syncScope: scope, initialSyncPolicy: INITIAL_SYNC_POLICY })
      invalidateChannelCounts(queryClient, id)
      setCompleted(true)
      toast.success('Sync configuration saved — store setup complete')
      onCreated?.(id)
      onOpenChange(false)
      // ?justConnected=1 shows the one-time "Import products" offer callout
      // on the store detail Products tab (§1.2). This navigate runs after
      // onCreated's (StoreConnectPage), so the flag survives.
      navigate({ to: '/op/channels/stores/$id', params: { id }, search: { justConnected: '1' } })
    } catch (e: any) {
      toast.error(e?.response?.data?.message ?? 'Saving sync configuration failed')
    } finally {
      setCompleting(false)
    }
  }

  const manualBlock = (
    <div className="space-y-3 rounded-[4px] border p-3">
      <div className="grid gap-2">
        <Label htmlFor="store-key">{authCopy.keyLabel} *</Label>
        <Input
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          name="ecomate-store-key"
          className="h-9 rounded-[4px]"
          id="store-key"
          value={consumerKey}
          onChange={(e) => setConsumerKey(e.target.value)}
          placeholder={authCopy.keyPlaceholder}
        />
      </div>
      <div className="grid gap-2">
        <Label htmlFor="store-secret">{authCopy.secretLabel} *</Label>
        <Input
          type="password"
          autoComplete="new-password"
          autoCapitalize="none"
          spellCheck={false}
          name="ecomate-store-secret"
          className="h-9 rounded-[4px]"
          id="store-secret"
          value={consumerSecret}
          onChange={(e) => setConsumerSecret(e.target.value)}
          placeholder={authCopy.secretPlaceholder}
        />
        {authCopy.secretHelper && (
          <p className="text-xs text-muted-foreground">{authCopy.secretHelper}</p>
        )}
      </div>
      <p className="text-xs text-muted-foreground">{authCopy.note}</p>
    </div>
  )

  return (
    <Dialog open={open} onOpenChange={(v) => { if (!v) reset(); onOpenChange(v) }}>
      <DialogContent className="max-w-lg rounded-[6px]">
        <DialogHeader>
          <DialogTitle>Connect a store</DialogTitle>
        </DialogHeader>
        <ol className="flex flex-wrap items-center gap-1 text-[11px]" aria-label="Connect steps">
          {WIZARD_STEPS.map((label, i) => (
            <li key={label} className="flex items-center gap-1">
              {i > 0 && <span className="text-muted-foreground">→</span>}
              <span
                className={
                  i === stepIndex
                    ? 'font-semibold text-foreground'
                    : i < stepIndex
                      ? 'text-muted-foreground line-through'
                      : 'text-muted-foreground'
                }
                aria-current={i === stepIndex ? 'step' : undefined}
              >
                {label}
              </span>
            </li>
          ))}
        </ol>
        <div className="space-y-4">
          <div className="space-y-2">
            <Label>Provider</Label>
            <div className="flex gap-2">
              {allowedProviders.map((p) => (
                <Button className="rounded-[4px]"
                  key={p.slug}
                  type="button"
                  variant={provider === p.slug ? 'default' : 'outline'}
                  disabled={!!createdId} onClick={() => { setProvider(p.slug); setManual(p.slug==='CUSTOM') }}
                >
                  {p.label}
                </Button>
              ))}
            </div>
            {allowedProviders.length === 0 && (
              <p className="text-xs text-muted-foreground">
                No external store provider is included in your current plan.
              </p>
            )}
          </div>
          <div className="grid gap-2">
            <Label htmlFor="store-name">Store name *</Label>
            <Input autoComplete="off" name="ecomate-store-name" className="h-9 rounded-[4px]" id="store-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Dhaka flagship store" />
          </div>
          <div className="grid gap-2">
            <Label htmlFor="store-domain">{authCopy.domainLabel} *</Label>
            <Input autoComplete="off" autoCapitalize="none" spellCheck={false} inputMode="url" name="ecomate-store-domain" aria-invalid={!!domain && !domainValid} className="h-9 rounded-[4px]" id="store-domain" value={domain} onChange={(e) => setDomain(e.target.value)} placeholder={authCopy.domainPlaceholder} />
          </div>
          {!manual && (provider === 'SHOPIFY' || provider === 'WOOCOMMERCE') && (
            <div className="space-y-2 rounded-[4px] border p-3">
              <Button className="rounded-[4px]" onClick={handleOAuthConnect} disabled={oauthLoading || !canOAuth}>
                {oauthLoading && <EcoMateLoader size="sm" className="mr-2 text-current" />}
                Connect with {provider === 'SHOPIFY' ? 'Shopify' : 'WooCommerce'}
              </Button>
              <p className="text-xs text-muted-foreground">
                Approve on {provider === 'SHOPIFY' ? 'Shopify' : 'WooCommerce'} — no keys to copy.
              </p>
            </div>
          )}

          {(provider === 'CUSTOM' || manual) ? <>{manualBlock}
            {provider !== 'CUSTOM' && <button type="button" className="text-left text-xs font-semibold text-primary-ink" onClick={() => setManual(false)}>Use one-click instead</button>}</>
          : <button type="button" className="text-left text-xs font-semibold text-primary-ink" onClick={() => setManual(true)}>Use manual credentials instead</button>}
          {probe && (
            <div className="space-y-2 rounded-[4px] border p-3">
              <div className="flex flex-wrap gap-2">
                <Badge className="rounded-[2px]" variant={probe.reachable ? 'default' : 'destructive'}>{probe.reachable ? 'Store reachable' : 'Store not reachable'}</Badge>
                <Badge className="rounded-[2px]" variant={probe.authenticated ? 'default' : 'destructive'}>{probe.authenticated ? 'Signed in' : 'Sign-in failed'}</Badge>
                <Badge className="rounded-[2px]" variant={probe.permissionsOk ? 'default' : 'secondary'}>{probe.permissionsOk ? 'Permissions OK' : 'Permissions missing'}</Badge>
                {probe.mediaReachable !== undefined && (
                  <Badge className="rounded-[2px]" variant={probe.mediaReachable ? 'default' : 'secondary'}>{probe.mediaReachable ? 'Media reachable' : 'Media not reachable'}</Badge>
                )}
                {probe.webhooksOk === false && (
                  <Badge className="rounded-[2px]" variant="secondary">Webhooks need attention</Badge>
                )}
              </div>
              {probe.webhooksOk === false && (
                <div className="text-xs text-muted-foreground">
                  Webhook list failed — webhook creation may fail; check the app&apos;s Admin API scopes in Shopify.
                </div>
              )}
              <CapabilityNotice capabilities={probe.capabilities} />
            </div>
          )}

          {probe?.authenticated && createdId && (
            <div className="space-y-3 rounded-[4px] border p-3">
              <div className="text-sm font-medium">Sync configuration</div>
              <div className="space-y-2">
                {(
                  [
                    ['products', 'Products'],
                    ['orders', 'Orders'],
                    ['stock', 'Stock status'],
                  ] as const
                ).map(([key, label]) => (
                  <label key={key} className="flex cursor-pointer items-center gap-2 text-sm">
                    <Checkbox className="rounded-[2px]"
                      checked={scope[key]}
                      onCheckedChange={(v) => setScope((s) => ({ ...s, [key]: v === true }))}
                    />
                    {label}
                  </label>
                ))}
              </div>
              <div className="text-xs text-muted-foreground">
                Existing store values stay as the starting point.
              </div>
              <Button className="rounded-[4px]" onClick={handleSaveAndComplete} disabled={completing}>
                {completing && <EcoMateLoader size="sm" className="mr-2 text-current" />}
                Save &amp; Complete
              </Button>
            </div>
          )}
        </div>
        {(createdId || manual || provider === 'CUSTOM') && (
          <DialogFooter>
            {!createdId ? (
              <Button className="rounded-[4px]" onClick={handleCreate} disabled={saving || !canCreate}>
                {saving && <EcoMateLoader size="sm" className="mr-2 text-current" />}
                Create store
              </Button>
            ) : (
              <Button className="rounded-[4px]" onClick={handleProbe} disabled={probing}>
                {probing && <EcoMateLoader size="sm" className="mr-2 text-current" />}
                Test connection
              </Button>
            )}
          </DialogFooter>
        )}
      </DialogContent>
    </Dialog>
  )
}

/**
 * Full-page connect wizard (`/op/channels/stores/new`): the same dialog,
 * always open, stepping back to the store list on close. `onCreated` fires
 * at Save & Complete (P9) — the dialog navigates to the store detail itself.
 */
export function StoreConnectPage() {
  const navigate = useNavigate()
  return (
    <StoreConnectDialog
      open
      onOpenChange={(v) => { if (!v) navigate({ to: '/op/channels/stores' }) }}
      onCreated={(id) => navigate({ to: '/op/channels/stores/$id', params: { id } })}
    />
  )
}
