import { useState } from 'react'
import { useNavigate } from '@tanstack/react-router'
import { useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { EcoMateLoader } from '@/assets/ecomate-loader'
import { storesApi, DEFAULT_SYNC_SCOPE, INITIAL_SYNC_POLICY, type SyncScope, type TestConnectionResponse } from './api'
import { STORES_KEYS } from './hooks'
import { CapabilityNotice } from './components/capability-notice'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Badge } from '@/components/ui/badge'
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter,
} from '@/components/ui/dialog'

const PROVIDERS = [
  { slug: 'WOOCOMMERCE', label: 'WooCommerce' },
  { slug: 'SHOPIFY', label: 'Shopify' },
  { slug: 'CUSTOM', label: 'Custom (Bridge v1)' },
] as const

/** P9 canonical wizard steps (§11): the dialog never skips or reorders these. */
const WIZARD_STEPS = [
  'Select Platform',
  'Provider Auth',
  'Verify',
  'Sync Configuration',
  'Complete',
] as const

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

  const reset = () => {
    setName(''); setDomain(''); setConsumerKey(''); setConsumerSecret('')
    setProbe(null); setCreatedId(null); setSavedCredentials(null)
    setScope({ ...DEFAULT_SYNC_SCOPE }); setCompleting(false); setCompleted(false)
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
  const stepIndex = completed ? 4 : probe?.authenticated ? 3 : createdId ? 2 : 1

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
        ...(consumerSecret ? { webhookSecret: consumerSecret } : {}),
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
          keyPlaceholder: 'Client ID from the Dev Dashboard app',
          secretLabel: 'Client Secret',
          secretPlaceholder: 'Client secret (also signs webhooks)',
          note: 'Client Credentials Grant: the app and the store must share a Dev Dashboard org. Webhook HMAC uses the client secret. Stock on Shopify is pushed as capped quantities (P13 projection, threshold 5) with read-back verification — EcoMate writes inventory levels.',
        }
      : provider === 'CUSTOM'
        ? {
            domainLabel: 'Bridge endpoint URL',
            domainPlaceholder: 'https://store.example.com',
            keyLabel: 'Bridge key',
            keyPlaceholder: 'Bearer key from the bridge manifest',
            secretLabel: 'Webhook secret (optional)',
            secretPlaceholder: 'Shared HMAC secret',
            note: 'The bridge reports its capabilities via manifest (P10); status-only stock is the tested default path.',
          }
        : {
            domainLabel: 'Store URL',
            domainPlaceholder: 'https://shop.example.com',
            keyLabel: 'Consumer key',
            keyPlaceholder: '',
            secretLabel: 'Consumer secret',
            secretPlaceholder: '',
            note: 'Credentials are encrypted at rest and write-only — they are never returned by any read.',
          }

  async function handleCreate() {
    if (!name.trim()) { toast.error('Store name is required'); return }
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
      queryClient.invalidateQueries({ queryKey: STORES_KEYS.all })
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
      queryClient.invalidateQueries({ queryKey: STORES_KEYS.all })
      queryClient.invalidateQueries({ queryKey: STORES_KEYS.detail(id) })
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
              {PROVIDERS.map((p) => (
                <Button className="rounded-[4px]"
                  key={p.slug}
                  type="button"
                  variant={provider === p.slug ? 'default' : 'outline'}
                  onClick={() => setProvider(p.slug)}
                >
                  {p.label}
                </Button>
              ))}
            </div>
          </div>
          <div className="grid gap-2">
            <Label htmlFor="store-name">Store name</Label>
            <Input className="h-9 rounded-[4px]" id="store-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Dhaka flagship store" />
          </div>
          <div className="grid gap-2">
            <Label htmlFor="store-domain">{authCopy.domainLabel}</Label>
            <Input className="h-9 rounded-[4px]" id="store-domain" value={domain} onChange={(e) => setDomain(e.target.value)} placeholder={authCopy.domainPlaceholder} />
          </div>
          <div className="grid grid-cols-2 gap-2">
            <div className="grid gap-2">
              <Label htmlFor="store-key">{authCopy.keyLabel}</Label>
              <Input className="h-9 rounded-[4px]" id="store-key" type="password" value={consumerKey} onChange={(e) => setConsumerKey(e.target.value)} autoComplete="off" placeholder={authCopy.keyPlaceholder} />
            </div>
            <div className="grid gap-2">
              <Label htmlFor="store-secret">{authCopy.secretLabel}</Label>
              <Input className="h-9 rounded-[4px]" id="store-secret" type="password" value={consumerSecret} onChange={(e) => setConsumerSecret(e.target.value)} autoComplete="off" placeholder={authCopy.secretPlaceholder} />
            </div>
          </div>
          <p className="text-xs text-muted-foreground">
            {authCopy.note}
          </p>

          {(provider === 'SHOPIFY' || provider === 'WOOCOMMERCE') && (
            <div className="space-y-2 rounded-[4px] border p-3">
              <Button className="rounded-[4px]" onClick={handleOAuthConnect} disabled={oauthLoading || !name.trim() || !domain.trim()}>
                {oauthLoading && <EcoMateLoader size="sm" className="mr-2 text-white dark:text-white" />}
                Connect with {provider === 'SHOPIFY' ? 'Shopify' : 'WooCommerce'}
              </Button>
              <p className="text-xs text-muted-foreground">
                One-click connect — approve on {provider === 'SHOPIFY' ? 'Shopify' : 'WooCommerce'}, no keys to copy. Manual connect below stays available.
              </p>
            </div>
          )}

          {probe && (
            <div className="space-y-2 rounded-[4px] border p-3">
              <div className="flex flex-wrap gap-2">
                <Badge className="rounded-[2px]" variant={probe.reachable ? 'default' : 'destructive'}>reachable: {String(probe.reachable)}</Badge>
                <Badge className="rounded-[2px]" variant={probe.authenticated ? 'default' : 'destructive'}>auth: {String(probe.authenticated)}</Badge>
                <Badge className="rounded-[2px]" variant={probe.permissionsOk ? 'default' : 'secondary'}>permissions: {String(probe.permissionsOk)}</Badge>
                {probe.mediaReachable !== undefined && (
                  <Badge className="rounded-[2px]" variant={probe.mediaReachable ? 'default' : 'secondary'}>media: {String(probe.mediaReachable)}</Badge>
                )}
                {probe.webhooksOk === false && (
                  <Badge className="rounded-[2px]" variant="secondary">webhooks: list failed — check app scopes</Badge>
                )}
              </div>
              <div className="text-xs text-muted-foreground">
                Stock fidelity: <span className="font-medium">{probe.capabilities.stockStatusFidelity}</span>
                {' · '}contact-check exposure: <span className="font-medium">{String(probe.capabilities.contactCheckExposure)}</span>
              </div>
              {probe.webhooksOk === false && (
                <div className="text-xs text-muted-foreground">
                  Webhook list failed — webhook creation may fail; check the app&apos;s Admin API scopes in Shopify.
                </div>
              )}
              <CapabilityNotice capabilities={probe.capabilities} />
            </div>
          )}

          <div className="rounded-[4px] border p-3 text-xs text-muted-foreground">
            Initial sync: <span className="font-medium">adopt existing</span> — store values stay the baseline.
          </div>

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
                Initial sync: <span className="font-medium">adopt existing</span>
              </div>
              <Button className="rounded-[4px]" onClick={handleSaveAndComplete} disabled={completing}>
                {completing && <EcoMateLoader size="sm" className="mr-2 text-white dark:text-white" />}
                Save &amp; Complete
              </Button>
            </div>
          )}
        </div>
        <DialogFooter>
          {!createdId ? (
            <Button className="rounded-[4px]" onClick={handleCreate} disabled={saving}>
              {saving && <EcoMateLoader size="sm" className="mr-2 text-white dark:text-white" />}
              Create store
            </Button>
          ) : (
            <Button className="rounded-[4px]" onClick={handleProbe} disabled={probing}>
              {probing && <EcoMateLoader size="sm" className="mr-2 text-white dark:text-white" />}
              Test connection
            </Button>
          )}
        </DialogFooter>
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
