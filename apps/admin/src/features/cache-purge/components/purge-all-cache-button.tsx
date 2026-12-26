import { useState } from 'react'
import { useMutation } from '@tanstack/react-query'
import { Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { ConfirmDialog } from '@/components/confirm-dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { useAuthStore } from '@/stores/auth-store'
import { rememberCacheVersion } from '@/lib/cache-version'
import {
  PURGE_LAYER_LABELS,
  PURGE_LAYER_ORDER,
  purgeAllCache,
  type PurgeAllResult,
  type PurgeLayerStatus,
} from '../api'

/**
 * "Purge all cache" — the manual escape hatch for stale devices
 * (P0 stale-bundle round, 2026-11-12; edge-tab redesign).
 *
 * Desktop: a mini reversed-D tab at the right edge around the
 * vertical middle — inset 2px with a full border (flush right:0 was
 * clipped by the scrollbar/viewport edge, audit 2026-12-26), a small semicircular
 * bulge into the page, one tiny trash icon, no label (Boss, 2026-12-07:
 * the D is a shape concept, not a big tab — keep it cute and compact:
 * 20px wide, 36px tall, 12px icon). Clicking it opens the options
 * menu; purging still requires the confirmation below. It sits at
 * z-40, under dialogs/toasts, so feedback is never covered by the
 * control that triggered it, and it takes no header space.
 *
 * The visible tab is deliberately narrower than the 24px minimum
 * target size, so an invisible 4px hit slop extends it leftwards
 * (transparent ::before, no visual footprint) for a 24px tap target.
 *
 * Mobile: NO floating tab (it would cover content on small screens).
 * Eligible roles reach the same flow from the account widget's
 * utility section instead (HeaderUserMenu renders the menu item and
 * mounts PurgeCacheDialogs outside the dropdown, so closing the menu
 * cannot unmount the confirmation).
 *
 * Superadmin-only, matching the backend @Roles('superadmin') gate;
 * confirmation before purging (it is heavy — the site is slower for
 * a bit while caches rebuild — and it affects the live storefront).
 *
 * Honest boundary, stated in the confirmation and the result: a server
 * button cannot clear the cache on a specific phone or browser
 * directly. The purge clears the server/CDN layers and bumps the cache
 * version, so every device loads fresh on its next visit.
 *
 * After a successful purge this tab remembers the new version itself
 * (so the periodic version check does not reload it while the result
 * is on screen) and offers an explicit "Reload this page now" button.
 */

const LAYER_STATUS_META: Record<
  PurgeLayerStatus,
  { label: string; className: string }
> = {
  purged: {
    label: 'Purged',
    className: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900 dark:text-emerald-200',
  },
  not_configured: {
    label: 'Not configured',
    className: 'bg-amber-100 text-amber-800 dark:bg-amber-900 dark:text-amber-200',
  },
  failed: {
    label: 'Failed',
    className: 'bg-red-100 text-red-800 dark:bg-red-900 dark:text-red-200',
  },
  skipped: {
    label: 'Skipped',
    className: 'bg-zinc-100 text-zinc-800 dark:bg-zinc-800 dark:text-zinc-200',
  },
}

export function PurgeAllCacheButton() {
  const role = useAuthStore((s) => s.auth.user?.role)
  const [confirmOpen, setConfirmOpen] = useState(false)
  // The role gate lives outside the mutation: non-superadmin users never
  // mount any query machinery (this also keeps the layout usable in
  // contexts without a QueryClientProvider, e.g. layout tests).
  if (role !== 'superadmin') return null
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type='button'
            aria-label='Purge cache'
            title='Purge cache'
            className='fixed right-[2px] top-1/2 z-40 hidden h-9 w-5 -translate-y-1/2 items-center justify-center rounded-l-full rounded-r-[4px] border border-border bg-background/90 text-muted-foreground shadow-sm backdrop-blur transition-colors before:absolute before:inset-y-0 before:-left-1 before:w-1 before:content-[""] hover:border-indigo-300 hover:text-indigo-600 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring dark:hover:border-indigo-700 dark:hover:text-indigo-400 md:flex'
          >
            <Trash2 className='h-3 w-3' aria-hidden />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent side='left' align='center' sideOffset={6}>
          <DropdownMenuItem onSelect={() => setConfirmOpen(true)}>
            <Trash2 className='h-4 w-4' aria-hidden />
            Purge all cache
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <PurgeCacheDialogs open={confirmOpen} onOpenChange={setConfirmOpen} />
    </>
  )
}

/**
 * Confirmation + result dialogs, controlled by the caller. The mobile
 * account-widget entry mounts this outside its dropdown menu.
 */
export function PurgeCacheDialogs({
  open: confirmOpen,
  onOpenChange: setConfirmOpen,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const role = useAuthStore((s) => s.auth.user?.role)
  if (role !== 'superadmin') return null
  return (
    <PurgeCacheDialogsInner
      open={confirmOpen}
      onOpenChange={setConfirmOpen}
    />
  )
}

function PurgeCacheDialogsInner({
  open: confirmOpen,
  onOpenChange: setConfirmOpen,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const [result, setResult] = useState<PurgeAllResult | null>(null)

  const purgeMut = useMutation({
    mutationFn: purgeAllCache,
    onSuccess: (data) => {
      setConfirmOpen(false)
      setResult(data)
      // This tab already knows the new version — do not let the periodic
      // version check reload it out from under the result dialog.
      rememberCacheVersion(data.version)
    },
    onError: () => {
      setConfirmOpen(false)
      toast.error('Could not purge the cache. Please try again.')
    },
  })

  const failedLayers = result
    ? PURGE_LAYER_ORDER.filter((k) => result.layers[k].status === 'failed')
    : []
  const notConfiguredLayers = result
    ? PURGE_LAYER_ORDER.filter((k) => result.layers[k].status === 'not_configured')
    : []

  return (
    <>
      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title='Purge all cache?'
        desc={
          <div className='space-y-2'>
            <p>
              This purges every cache for this website — the admin panel and
              the customer storefront. The site will be slower for a bit
              while the caches rebuild.
            </p>
            <p>
              This cannot clear the cache on any specific phone or browser
              directly. Instead it bumps the cache version, so every device
              loads fresh on its next visit.
            </p>
          </div>
        }
        confirmText='Purge all cache'
        destructive
        isLoading={purgeMut.isPending}
        handleConfirm={() => purgeMut.mutate()}
      />

      <Dialog open={result !== null} onOpenChange={(open) => { if (!open) setResult(null) }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {failedLayers.length > 0
                ? 'Cache purge finished with problems'
                : 'Cache purged'}
            </DialogTitle>
            <DialogDescription>
              {failedLayers.length > 0
                ? 'Some layers could not be purged. The layers below show what actually happened.'
                : 'Every layer below shows what actually happened.'}
            </DialogDescription>
          </DialogHeader>
          {result && (
            <div className='space-y-3'>
              {PURGE_LAYER_ORDER.map((key) => {
                const layer = result.layers[key]
                const meta = LAYER_STATUS_META[layer.status]
                return (
                  <div key={key} className='space-y-1'>
                    <div className='flex items-center justify-between gap-2'>
                      <span className='text-sm font-medium'>
                        {PURGE_LAYER_LABELS[key]}
                      </span>
                      <Badge className={meta.className}>{meta.label}</Badge>
                    </div>
                    <p className='text-sm text-muted-foreground'>{layer.detail}</p>
                  </div>
                )
              })}
              {notConfiguredLayers.length > 0 && (
                <p className='text-sm text-muted-foreground'>
                  A layer marked “Not configured” needs an owner-side step
                  before it can be purged — see its note above.
                </p>
              )}
              <p className='text-sm text-muted-foreground'>
                Devices that still show old pages are running a cached copy
                from before this purge — they will load fresh on their next
                visit. If a phone still shows the old version, close its
                admin tabs completely and reopen them.
              </p>
            </div>
          )}
          <DialogFooter>
            <Button variant='outline' onClick={() => setResult(null)}>
              Close
            </Button>
            <Button onClick={() => window.location.reload()}>
              Reload this page now
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
