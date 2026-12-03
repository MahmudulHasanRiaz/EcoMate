import { useState } from 'react'
import { useNavigate } from '@tanstack/react-router'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { EcoMateLoader } from '@/assets/ecomate-loader'
import { storesApi, type StoreResponse } from './api'
import { STORES_KEYS } from './hooks'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter,
} from '@/components/ui/dialog'

function copyFor(kind: string) {
  if (kind === 'SHOPIFY') {
    return {
      keyLabel: 'Client ID',
      keyPlaceholder: 'Paste client ID',
      secretLabel: 'Client Secret',
      secretPlaceholder: 'Paste client secret',
      note: 'Use the new app credentials if the Shopify app was recreated.',
    }
  }
  if (kind === 'CUSTOM') {
    return {
      keyLabel: 'Bridge key',
      keyPlaceholder: 'Bearer key from the bridge manifest',
      secretLabel: 'Webhook secret (optional)',
      secretPlaceholder: 'Shared HMAC secret',
      note: 'Credentials are encrypted at rest and write-only.',
    }
  }
  return {
    keyLabel: 'Consumer key',
    keyPlaceholder: 'ck_…',
    secretLabel: 'Consumer secret',
    secretPlaceholder: 'cs_…',
    note: 'Credentials are encrypted at rest and write-only.',
  }
}

function credentialsFor(kind: string, domain: string, key: string, secret: string) {
  if (kind === 'SHOPIFY') return { shop: domain, clientId: key, clientSecret: secret }
  if (kind === 'CUSTOM') {
    return { baseUrl: domain, bridgeKey: key, ...(secret ? { webhookSecret: secret } : {}) }
  }
  return { baseUrl: domain, consumerKey: key, consumerSecret: secret }
}

/**
 * Reconnect a DISCONNECTED store (§8.10: same Store row, identity/mappings/
 * history retained). Shopify/WooCommerce reconnect one-click via the same
 * OAuth authorize endpoints as the connect wizard (Boss D5/D18) — the
 * callback re-auths the existing row; manual credentials stay as a
 * collapsed fallback. Custom (Bridge) is manual-only.
 */
export function StoreReconnectDialog({
  store,
  onClose,
  mode = 'reconnect',
}: {
  store: StoreResponse | null
  onClose: () => void
  mode?: 'reconnect' | 'rotate'
}) {
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const [key, setKey] = useState('')
  const [secret, setSecret] = useState('')
  const [manualOpen, setManualOpen] = useState(false)
  const [oauthLoading, setOauthLoading] = useState(false)
  const copy = copyFor(store?.kind ?? '')
  const isOAuthKind = store?.kind === 'SHOPIFY' || store?.kind === 'WOOCOMMERCE'
  const providerLabel = store?.kind === 'SHOPIFY' ? 'Shopify' : 'WooCommerce'
  const domain = store?.domainNormalised ?? ''
  const showManual = mode === 'rotate' || !isOAuthKind || manualOpen

  const reset = () => {
    setKey(''); setSecret(''); setManualOpen(false); setOauthLoading(false)
  }

  const reconnectMut = useMutation({
    mutationFn: () => mode === 'rotate'
      ? storesApi.rotateCredentials(store!.id, credentialsFor(store!.kind, domain, key.trim(), secret))
      : storesApi.reconnect(store!.id, credentialsFor(store!.kind, domain, key.trim(), secret)),
    onSuccess: () => {
      toast.success(mode === 'rotate' ? 'Credentials rotated' : 'Reconnect started — run Test Connection to verify')
      queryClient.invalidateQueries({ queryKey: STORES_KEYS.all })
      onClose()
      if (mode !== 'rotate') navigate({ to: '/op/channels/stores/$id', params: { id: store!.id } })
    },
    onError: (e: any) => toast.error(e?.response?.data?.message ?? (mode === 'rotate' ? 'Credential rotation failed' : 'Reconnect failed')),
  })

  async function handleOAuthReconnect() {
    if (!store || !domain) return
    setOauthLoading(true)
    try {
      const { authorizeUrl } = await storesApi.oauthAuthorize(
        store.kind === 'SHOPIFY' ? 'shopify' : 'woocommerce',
        {
          shop: domain,
          storeUrl: `https://${domain}`,
          name: store.name,
        },
      )
      if (!authorizeUrl) { toast.error('Could not start one-click reconnect'); return }
      window.open(authorizeUrl, '_self')
    } catch (e: any) {
      toast.error(e?.response?.data?.message ?? 'One-click reconnect failed — use manual credentials below')
    } finally {
      setOauthLoading(false)
    }
  }

  return (
    <Dialog open={store !== null} onOpenChange={(v) => { if (!v) { reset(); onClose() } }}>
      <DialogContent className="max-w-sm rounded-[6px]">
        <DialogHeader>
          <DialogTitle>{mode === 'rotate' ? 'Rotate credentials' : 'Reconnect'} {store?.name ?? 'store'}</DialogTitle>
        </DialogHeader>
        <div className="space-y-3">
          {mode !== 'rotate' && isOAuthKind && !manualOpen && (
            <>
              <Button
                className="w-full rounded-[4px]"
                onClick={handleOAuthReconnect}
                disabled={oauthLoading || !domain}
              >
                {oauthLoading && <EcoMateLoader size="sm" className="mr-2 text-white dark:text-white" />}
                Connect with {providerLabel}
              </Button>
              {domain && (
                <p className="text-center text-xs text-muted-foreground">{domain}</p>
              )}
              <Button
                type="button"
                variant="link"
                size="sm"
                className="w-full text-muted-foreground rounded-[4px]"
                onClick={() => setManualOpen(true)}
              >
                Use manual credentials instead
              </Button>
            </>
          )}
          {showManual && (
            <div className="space-y-3">
              <div className="grid gap-1.5">
                <Label htmlFor="re-key">{copy.keyLabel} *</Label>
                <Input className="h-9 rounded-[4px]"
                  id="re-key" name="ecomate-store-key"
                  type="text" autoCapitalize="none" spellCheck={false}
                  autoComplete="off"
                  value={key}
                  onChange={(e) => setKey(e.target.value)}
                  placeholder={copy.keyPlaceholder}
                />
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor="re-secret">{copy.secretLabel}{store?.kind !== 'CUSTOM' ? ' *' : ''}</Label>
                <Input className="h-9 rounded-[4px]"
                  id="re-secret" name="ecomate-store-secret"
                  type="password" autoCapitalize="none" spellCheck={false}
                  autoComplete="new-password"
                  value={secret}
                  onChange={(e) => setSecret(e.target.value)}
                  placeholder={copy.secretPlaceholder}
                />
              </div>
              <p className="text-xs text-muted-foreground">{copy.note}</p>
              {mode !== 'rotate' && isOAuthKind && (
                <Button
                  type="button"
                  variant="link"
                  size="sm"
                  className="w-full text-muted-foreground rounded-[4px]"
                  onClick={() => setManualOpen(false)}
                >
                  Use one-click instead
                </Button>
              )}
            </div>
          )}
        </div>
        {showManual && (
          <DialogFooter>
            <Button className="rounded-[4px]"
              onClick={() => reconnectMut.mutate()}
              disabled={reconnectMut.isPending || !key.trim() || (!secret && store?.kind !== 'CUSTOM')}
            >
              {reconnectMut.isPending && <EcoMateLoader size="sm" className="mr-2 text-white dark:text-white" />}
              {mode === 'rotate' ? 'Rotate credentials' : 'Reconnect'}
            </Button>
          </DialogFooter>
        )}
      </DialogContent>
    </Dialog>
  )
}
