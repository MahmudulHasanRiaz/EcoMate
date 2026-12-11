import { useState } from 'react'
import { toast } from 'sonner'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { handleServerError } from '@/lib/handle-server-error'
import { ChannelsBrandScope, cleanChannelText, fmtDateTime, humanize, isUuidLike } from './channel-pages'
import { useSyncOverrides, useForceEcoMate, useKeepExternal, useRetryOverrides } from './sync-hooks'


/** Human-readable override values: backend may send JSON-stringified
 * objects/arrays, booleans, numbers, ISO dates or plain strings. Never
 * render raw JSON or a bare UUID. */
function formatOverrideValue(value: unknown, depth = 0): string | null {
  if (value === null || value === undefined || value === '') return null
  if (typeof value === 'boolean') return value ? 'Yes' : 'No'
  if (typeof value === 'number') return Number.isFinite(value) ? value.toLocaleString('en-GB') : null
  if (typeof value === 'string') {
    const text = value.trim()
    if (!text) return null
    if (/^(true|false)$/i.test(text)) return /^true$/i.test(text) ? 'Yes' : 'No'
    if (isUuidLike(text)) return 'Reference recorded'
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(text)) return fmtDateTime(text)
    if ((text.startsWith('{') && text.endsWith('}')) || (text.startsWith('[') && text.endsWith(']'))) {
      // Unparseable (e.g. truncated upstream) JSON must never render raw.
      try { return formatOverrideValue(JSON.parse(text), depth) } catch { return 'Value recorded' }
    }
    if (text.startsWith('{') || text.startsWith('[')) return 'Value recorded'
    return cleanChannelText(text)
  }
  if (Array.isArray(value)) {
    if (!value.length) return 'None'
    const items = value.map(item => formatOverrideValue(item, depth + 1)).filter(Boolean)
    return items.length ? items.join(', ') : 'None'
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .map(([key, item]) => {
        const formatted = depth >= 2 ? null : formatOverrideValue(item, depth + 1)
        return formatted ? `${humanize(key)}: ${formatted}` : null
      })
      .filter(Boolean)
    return entries.length ? entries.join(' · ') : 'None'
  }
  return cleanChannelText(String(value))
}

/**
 * Overrides view (§11): per field EcoMate value, external value, baseline
 * value, ownership, evidence (plugin/inferred), last pushed — with Force
 * EcoMate Value and Keep External Value. Only an explicit, audited operator
 * action resolves a drift (BR-04); retries never resolve (BR-26).
 */
export function SyncOverrides({ storeId }: { storeId?: string }) {
  const { data: rows, refetch } = useSyncOverrides(storeId)
  const forceMut = useForceEcoMate()
  const keepMut = useKeepExternal()
  const retryMut = useRetryOverrides()
  const [page,setPage]=useState(1)
  const [confirm, setConfirm] = useState<{ storeId: string; productId: string; field: string; mode: 'reset' | 'keep' } | null>(null)

  const act = (storeId: string, productId: string, field: string, mode: 'reset' | 'keep') => {
    const mut = mode === 'reset' ? forceMut : keepMut
    mut.mutate(
      { storeId, productId, fields: [field] },
      {
        onSuccess: () => {
          toast.success(mode === 'reset' ? 'EcoMate value forced' : 'External value kept (baseline rebased)')
          void refetch()
        },
        onError: handleServerError,
      },
    )
  }

  return (
    <ChannelsBrandScope>
      <Card className="rounded-[4px] shadow-none">
        <CardContent className="space-y-2 pt-4">
          {(rows ?? []).slice((page-1)*25,page*25).map((row) => (
            <div key={row.id} className="border-b py-2 last:border-0">
              <div className="flex flex-wrap items-center gap-2">
                <Badge className="rounded-[2px]" variant={row.ownership === 'CONFLICT' ? 'destructive' : 'outline'}>{humanize(row.ownership)}</Badge>
                <span className="text-sm font-medium">{humanize(row.field)}</span>
                <Badge className="rounded-[2px]" variant="secondary">{row.evidence === 'PLUGIN' ? 'Plugin evidence' : row.evidence === 'INFERRED' ? 'Inferred evidence' : 'Evidence not recorded'}</Badge>
                <span className="min-w-0 break-words text-xs text-muted-foreground">{(!isUuidLike(row.productName) && row.productName) || 'Product'}{row.productSku && !isUuidLike(row.productSku) ? ` · ${row.productSku}` : ''}{row.storeName && !isUuidLike(row.storeName) ? ` · ${row.storeName}` : ''}</span>
              </div>
              <div className="mt-1.5 grid gap-1.5 text-xs sm:grid-cols-2">
                <div className="min-w-0 rounded-[4px] border bg-muted/30 px-2 py-1.5">
                  <span className="font-bold text-muted-foreground">EcoMate value</span>
                  <span className={`block min-w-0 break-words font-medium leading-snug ${formatOverrideValue(row.ecoMateValue) ? '' : 'italic text-muted-foreground'}`}>{formatOverrideValue(row.ecoMateValue) ?? 'Not recorded'}</span></div>
                <div className="min-w-0 rounded-[4px] border bg-muted/30 px-2 py-1.5">
                  <span className="font-bold text-muted-foreground">Store value</span>
                  <span className={`block min-w-0 break-words font-medium leading-snug ${formatOverrideValue(row.externalValue) ? '' : 'italic text-muted-foreground'}`}>{formatOverrideValue(row.externalValue) ?? 'Changed on store — value not recorded'}</span></div>
              </div>
              <div className="mt-1 text-xs text-muted-foreground">Last pushed: {fmtDateTime(row.lastPushedAt)} · Updated: {fmtDateTime(row.updatedAt)}</div>
              <div className="mt-2 flex flex-wrap gap-2">
                <Button className="rounded-[4px]" size="sm" variant="outline" onClick={() => setConfirm({ storeId: row.storeId, productId: row.productId, field: row.field, mode: 'reset' })}>
                  Force EcoMate Value
                </Button>
                <Button className="rounded-[4px]" size="sm" variant="outline" onClick={() => setConfirm({ storeId: row.storeId, productId: row.productId, field: row.field, mode: 'keep' })}>
                  Keep External Value
                </Button>
              </div>
            </div>
          ))}
          {(rows ?? []).length === 0 && <p className="text-sm text-muted-foreground">No pending overrides — every field agrees with EcoMate.</p>}
          {(rows ?? []).length > 25 && <div className="flex items-center gap-2 pt-2 text-sm text-muted-foreground">
            <Button size="sm" variant="outline" className="rounded-[4px]" disabled={page<=1} onClick={()=>setPage(page-1)}>Prev</Button>
            <span>Page {page} of {Math.ceil((rows??[]).length/25)} · {(rows??[]).length} overrides</span>
            <Button size="sm" variant="outline" className="rounded-[4px]" disabled={page>=Math.ceil((rows??[]).length/25)} onClick={()=>setPage(page+1)}>Next</Button></div>}
        </CardContent>
      </Card>
      {(rows ?? []).length > 0 && (
        <Button
          className="mt-3 rounded-[4px]"
          variant="outline"
          size="sm"
          disabled={retryMut.isPending}
          onClick={() =>
            retryMut.mutate((rows ?? []).map((r) => r.id), {
              onSuccess: (res: unknown) => {
                toast.success(`Re-evaluated ${(res as { requeued: number }).requeued} overrides (nothing auto-resolved)`)
                void refetch()
              },
              onError: handleServerError,
            })
          }
        >
          Re-evaluate all (never auto-resolves)
        </Button>
      )}
      <ConfirmDialog
        open={!!confirm}
        onOpenChange={(open) => { if (!open) setConfirm(null) }}
        title={confirm?.mode === 'reset' ? 'Force EcoMate Value?' : 'Keep External Value?'}
        desc={
          confirm?.mode === 'reset'
            ? `This overwrites the store's local "${humanize(confirm?.field)}" with EcoMate's value. The action is audited.`
            : `This rebases the baseline to the store's "${humanize(confirm?.field)}" value. A later EcoMate edit will push normally. The action is audited.`
        }
        confirmText={confirm?.mode === 'reset' ? 'Force EcoMate Value' : 'Keep External Value'}
        handleConfirm={() => {
          if (confirm) act(confirm.storeId, confirm.productId, confirm.field, confirm.mode)
          setConfirm(null)
        }}
      />
    </ChannelsBrandScope>
  )
}
