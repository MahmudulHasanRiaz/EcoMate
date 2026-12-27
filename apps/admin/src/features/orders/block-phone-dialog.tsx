import { useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { blockedEntriesApi } from '@/features/blocking/api'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'

export function uniquePhones(phones: string[]): string[] {
  return Array.from(new Set(phones.map(p => p.trim()).filter(Boolean)))
}

interface BlockPhoneDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  phones: string[]
  contextLabel?: string
  /** Called after at least one number was blocked (e.g. so an order page can refetch its live block state). */
  onBlocked?: () => void
}

/**
 * Blocks order placement for one or more phone numbers straight from the
 * orders list / order detail — the same authoritative rule enforced at
 * order creation (backend rejects blocked phones).
 */
export function BlockPhoneDialog({
  open,
  onOpenChange,
  phones,
  contextLabel,
  onBlocked,
}: BlockPhoneDialogProps) {
  const qc = useQueryClient()
  const [reason, setReason] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const unique = uniquePhones(phones)

  const handleBlock = async () => {
    if (unique.length === 0) return
    setSubmitting(true)
    try {
      const results = await Promise.all(
        unique.map(phone =>
          blockedEntriesApi.create({
            type: 'phone',
            value: phone,
            reason: reason.trim() || `Blocked from order${contextLabel ? ` ${contextLabel}` : ''}`,
            blockType: 'order',
          }).then((res: any) => ({ phone, id: (res?.id ?? res?.data?.id ?? null) as string | null, error: null }))
            .catch((e) => ({ phone, id: null, error: e })),
        ),
      )
      const failedBlocks = results.filter((r) => r.error !== null)
      const succeeded = unique.length - failedBlocks.length
      await qc.invalidateQueries({ queryKey: ['blocked-entries'] })
      if (succeeded > 0) {
        onBlocked?.()
        const blocked = results.filter((r) => r.error === null)
        toast.success(
          succeeded === 1 ? '1 phone blocked from ordering' : `${succeeded} phones blocked from ordering`,
          {
            action: {
              label: 'Undo',
              onClick: async () => {
                try {
                  for (const b of blocked) {
                    let id = b.id
                    if (!id) {
                      const entries = await blockedEntriesApi.list('phone', b.phone)
                      id = entries.find((e) => e.value === b.phone && e.isActive)?.id ?? null
                    }
                    if (id) await blockedEntriesApi.unblock('phone', id)
                  }
                  await qc.invalidateQueries({ queryKey: ['blocked-entries'] })
                  onBlocked?.()
                  toast.success('Block removed')
                } catch {
                  toast.error('Undo failed')
                }
              },
            },
          },
        )
      }
      if (failedBlocks.length > 0) {
        toast.error(`${failedBlocks.length} phone(s) could not be blocked`)
        failedBlocks.slice(0, 3).forEach(({ phone, error }) =>
          toast.error(`${phone}: ${error?.response?.data?.message || 'Failed to block'}`, { id: phone }),
        )
        return
      }
      setReason('')
      onOpenChange(false)
    } catch {
      toast.error('Failed to block phone(s)')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className='sm:max-w-md rounded-[6px]'>
        <DialogHeader>
          <DialogTitle>Block phone from ordering</DialogTitle>
          <DialogDescription>
            Orders placed from {unique.map(p => `"${p}"`).join(', ')} will be rejected with a block message.
            {contextLabel && <> Source order: {contextLabel}.</>}
          </DialogDescription>
        </DialogHeader>
        <div className='space-y-2'>
          <Label htmlFor='block-reason'>Reason (optional)</Label>
          <Textarea
            id='block-reason'
            value={reason}
            onChange={e => setReason(e.target.value)}
            placeholder='e.g. Repeated COD refusal'
            rows={3}
          />
        </div>
        <DialogFooter>
          <Button variant='outline' onClick={() => onOpenChange(false)} disabled={submitting}>
            Cancel
          </Button>
          <Button
            variant='destructive'
            onClick={handleBlock}
            disabled={submitting || unique.length === 0}
          >
            {submitting ? 'Blocking…' : 'Block ordering'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
