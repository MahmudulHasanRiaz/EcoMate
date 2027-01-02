import { useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate } from '@tanstack/react-router'
import {
  AlertTriangle, Check, Globe, MoreVertical, Palette, Plus, Power, Star,
  Trash2,
} from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import {
  Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog'
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  slugifyWebsiteName, websiteSubdomainHost, websitesApi,
  type EcoMateWebsite, type WebsiteEntitlement,
} from './api'

/**
 * Phase 5 lifecycle controls — rendered only when the platform
 * flag is on (entitlement.enabled) and the user is Owner/Admin.
 * Text-less: labels, pills and buttons only (Boss rule); BN via
 * the language phrase layer, Anek Bangla from the admin shell.
 * User-visible name is always "EcoMate Website".
 */

const err = (e: any) =>
  toast.error(e?.response?.data?.message ?? 'Failed')

function useLifecycle() {
  const qc = useQueryClient()
  return () => {
    qc.invalidateQueries({ queryKey: ['websites'] })
    qc.invalidateQueries({ queryKey: ['website-entitlement'] })
  }
}

export function AddWebsiteButton({
  entitlement,
}: {
  entitlement: WebsiteEntitlement
}) {
  const refresh = useLifecycle()
  const navigate = useNavigate()
  const [open, setOpen] = useState(false)
  const [name, setName] = useState('')
  const [slug, setSlug] = useState('')
  const [slugTouched, setSlugTouched] = useState(false)
  const create = useMutation({
    mutationFn: () => websitesApi.create(name.trim(), slug.trim()),
    onSuccess: (res: any) => {
      toast.success('EcoMate Website added')
      setOpen(false)
      setName('')
      setSlug('')
      setSlugTouched(false)
      refresh()
      // Straight to this website's own branding — a second
      // website must not silently keep the first one's logo.
      const id = res?.website?.id
      if (id) {
        navigate({
          to: '/op/channels/website',
          search: { website: id, section: 'branding' } as any,
        })
      }
    },
    onError: err,
  })
  // Trial with its one website: upgrade prompt, not a dead add.
  const trialFull =
    entitlement.trial &&
    (entitlement.activeCount ?? 0) >= (entitlement.allowedActive ?? 1)
  if (trialFull) {
    return (
      <Button size='sm' variant='outline' className='h-8 rounded-[4px]' asChild>
        <Link to='/mon/subscription'>Upgrade plan</Link>
      </Button>
    )
  }
  const extra = (entitlement.activeCount ?? 0) >= 1
  const price = entitlement.billing?.price
  return (
    <>
      <Button
        size='sm'
        className='h-8 rounded-[4px]'
        onClick={() => setOpen(true)}
      >
        <Plus className='mr-1 h-3.5 w-3.5' />
        Add EcoMate Website
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className='rounded-[6px] sm:max-w-[400px]'>
          <DialogHeader>
            <DialogTitle>Add EcoMate Website</DialogTitle>
          </DialogHeader>
          <div className='space-y-3'>
            <div className='space-y-1.5'>
              <Label htmlFor='website-name'>Name</Label>
              <Input
                id='website-name'
                value={name}
                onChange={(e) => {
                  setName(e.target.value)
                  if (!slugTouched) setSlug(slugifyWebsiteName(e.target.value))
                }}
                className='rounded-[4px]'
              />
            </div>
            <div className='space-y-1.5'>
              <Label htmlFor='website-slug'>Subdomain</Label>
              <Input
                id='website-slug'
                value={slug}
                onChange={(e) => {
                  setSlugTouched(true)
                  setSlug(e.target.value.toLowerCase())
                }}
                className='rounded-[4px]'
              />
              {slug.trim() && entitlement.primaryDomain && (
                <p className='truncate text-xs font-semibold text-muted-foreground'>
                  {websiteSubdomainHost(
                    entitlement.tenantSlug,
                    slug,
                    entitlement.primaryDomain,
                    // First live website is the default (own
                    // slug label); every extra website is a
                    // tenant-prefixed secondary subdomain.
                    (entitlement.liveCount ?? entitlement.activeCount ?? 0) === 0,
                  ) ?? 'Subdomain is too long'}
                </p>
              )}
            </div>
            {extra && price && entitlement.billing?.chargeEnabled && (
              <p className='text-xs font-semibold text-muted-foreground'>
                +{price} {entitlement.billing?.currency ?? ''}/month
              </p>
            )}
          </div>
          <DialogFooter>
            <Button
              variant='outline'
              className='rounded-[4px]'
              onClick={() => setOpen(false)}
            >
              Cancel
            </Button>
            <Button
              className='rounded-[4px]'
              disabled={!name.trim() || !slug.trim() || create.isPending}
              onClick={() => create.mutate()}
            >
              Add
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}

export function WebsiteRowMenu({ website, canDelete = true, onDeleted }: {
  website: EcoMateWebsite
  /** False for the default while siblings exist (API blocks it;
   *  hide instead of offering a dead action). */
  canDelete?: boolean
  /** Settings page: leave the deleted website's settings. */
  onDeleted?: () => void
}) {
  const refresh = useLifecycle()
  const [deleteOpen, setDeleteOpen] = useState(false)
  const [confirmSlug, setConfirmSlug] = useState('')
  const act = useMutation({
    mutationFn: (fn: () => Promise<unknown>) => fn(),
    onSuccess: (_data, _fn, _ctx) => {
      toast.success('Saved')
      const wasDelete = deleteOpen
      setDeleteOpen(false)
      setConfirmSlug('')
      refresh()
      if (wasDelete) onDeleted?.()
    },
    onError: err,
  })
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            size='sm'
            variant='outline'
            className='h-8 w-8 rounded-[4px] p-0'
            aria-label='EcoMate Website actions'
          >
            <MoreVertical className='h-4 w-4' />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align='end' className='rounded-[4px]'>
          <DropdownMenuItem asChild>
            <Link to='/op/channels/website'
              search={{ website: website.id, section: 'branding' } as any}>
              <Palette className='mr-2 h-4 w-4' />
              Branding
            </Link>
          </DropdownMenuItem>
          <DropdownMenuItem asChild>
            <Link to='/op/channels/website'
              search={{ website: website.id, section: 'domains' } as any}>
              <Globe className='mr-2 h-4 w-4' />
              Domains
            </Link>
          </DropdownMenuItem>
          {website.status === 'ACTIVE' && (
            <DropdownMenuItem
              onClick={() => act.mutate(() => websitesApi.disable(website.id))}
            >
              <Power className='mr-2 h-4 w-4' />
              Disable
            </DropdownMenuItem>
          )}
          {website.status === 'DISABLED' && (
            <DropdownMenuItem
              onClick={() => act.mutate(() => websitesApi.enable(website.id))}
            >
              <Power className='mr-2 h-4 w-4' />
              Enable
            </DropdownMenuItem>
          )}
          {!website.isDefault && (
            <DropdownMenuItem
              onClick={() => act.mutate(() => websitesApi.makeDefault(website.id))}
            >
              <Star className='mr-2 h-4 w-4' />
              Make default
            </DropdownMenuItem>
          )}
          {canDelete && (
            <DropdownMenuItem
              className='text-destructive focus:text-destructive'
              onClick={() => setDeleteOpen(true)}
            >
              <Trash2 className='mr-2 h-4 w-4' />
              Delete
            </DropdownMenuItem>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      <Dialog open={deleteOpen} onOpenChange={setDeleteOpen}>
        <DialogContent className='rounded-[6px] sm:max-w-[400px]'>
          <DialogHeader>
            <DialogTitle>Delete EcoMate Website</DialogTitle>
          </DialogHeader>
          <div className='space-y-1.5'>
            <Label htmlFor='delete-slug'>{website.slug}</Label>
            <Input
              id='delete-slug'
              value={confirmSlug}
              onChange={(e) => setConfirmSlug(e.target.value)}
              placeholder={website.slug}
              className='rounded-[4px]'
            />
          </div>
          <DialogFooter>
            <Button
              variant='outline'
              className='rounded-[4px]'
              onClick={() => setDeleteOpen(false)}
            >
              Cancel
            </Button>
            <Button
              variant='destructive'
              className='rounded-[4px]'
              disabled={confirmSlug !== website.slug || act.isPending}
              onClick={() =>
                act.mutate(() => websitesApi.remove(website.id, confirmSlug))
              }
            >
              Delete
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}

/** Downgrade choice: tenant picks survivors; rest go public-off
 *  (data kept, restored on re-upgrade — never auto-deleted). */
export function DowngradeChoice({
  entitlement,
  websites,
}: {
  entitlement: WebsiteEntitlement
  websites: EcoMateWebsite[]
}) {
  const refresh = useLifecycle()
  const [open, setOpen] = useState(false)
  const allowed = entitlement.allowedActive ?? 1
  const [picked, setPicked] = useState<string[]>([])
  const choose = useMutation({
    mutationFn: () => websitesApi.chooseSurvivors(picked),
    onSuccess: () => {
      toast.success('Saved')
      setOpen(false)
      refresh()
    },
    onError: err,
  })
  if (!entitlement.choiceRequired) return null
  const active = websites.filter((w) => w.status === 'ACTIVE')
  const toggle = (id: string) =>
    setPicked((prev) =>
      prev.includes(id)
        ? prev.filter((x) => x !== id)
        : prev.length < allowed
          ? [...prev, id]
          : prev,
    )
  return (
    <>
      <div className='flex flex-wrap items-center gap-2 border-b bg-amber-500/10 px-3 py-2'>
        <AlertTriangle className='h-4 w-4 text-amber-600' />
        <span className='flex-1 text-[13px] font-bold'>
          Choose EcoMate Website to keep public
          {entitlement.graceEndsAt
            ? ` · ${new Date(entitlement.graceEndsAt).toLocaleDateString()}`
            : ''}
        </span>
        <Button
          size='sm'
          className='h-8 rounded-[4px]'
          onClick={() => {
            setPicked(
              active.filter((w) => w.isDefault).map((w) => w.id).slice(0, allowed),
            )
            setOpen(true)
          }}
        >
          Choose
        </Button>
      </div>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className='rounded-[6px] sm:max-w-[420px]'>
          <DialogHeader>
            <DialogTitle>
              Choose EcoMate Website to keep public ({picked.length}/{allowed})
            </DialogTitle>
          </DialogHeader>
          <div className='space-y-1'>
            {active.map((w) => (
              <label
                key={w.id}
                className='flex min-h-[44px] cursor-pointer items-center gap-2.5 rounded-[4px] px-2 hover:bg-muted/40'
              >
                <Checkbox
                  checked={picked.includes(w.id)}
                  onCheckedChange={() => toggle(w.id)}
                />
                <span className='min-w-0 flex-1'>
                  <span className='block truncate text-sm font-bold'>
                    {w.name || w.slug}
                  </span>
                  <span className='block truncate text-xs text-muted-foreground'>
                    {w.domain || w.slug}
                  </span>
                </span>
                {picked.includes(w.id) && (
                  <Check className='h-4 w-4 text-primary-ink' />
                )}
              </label>
            ))}
          </div>
          <DialogFooter>
            <Button
              variant='outline'
              className='rounded-[4px]'
              onClick={() => setOpen(false)}
            >
              Cancel
            </Button>
            <Button
              className='rounded-[4px]'
              disabled={picked.length === 0 || choose.isPending}
              onClick={() => choose.mutate()}
            >
              Save
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
