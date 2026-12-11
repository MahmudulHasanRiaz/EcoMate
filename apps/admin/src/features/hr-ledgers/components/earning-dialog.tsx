import { useState } from 'react'
import { EcoMateLoader } from '@/assets/ecomate-loader'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
  DialogTrigger,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { DatePicker } from '@/components/date-picker'
import { toDhakaDateString } from '@/lib/dhaka-time'
import { useCreateEarningMutation } from '../hooks'
import type { EarningType } from '../api'

const EARNING_TYPES: { value: EarningType; label: string }[] = [
  { value: 'bonus', label: 'Bonus' },
  { value: 'incentive', label: 'Incentive' },
  { value: 'commission', label: 'Commission' },
  { value: 'other', label: 'Other' },
]

export function EarningDialog({ employeeId }: { employeeId: string }) {
  const [open, setOpen] = useState(false)
  const [type, setType] = useState<EarningType>('bonus')
  const [amount, setAmount] = useState('')
  const [reason, setReason] = useState('')
  const [from, setFrom] = useState<Date | undefined>()
  const [to, setTo] = useState<Date | undefined>()

  const createMut = useCreateEarningMutation(employeeId)

  function reset() {
    setType('bonus')
    setAmount('')
    setReason('')
    setFrom(undefined)
    setTo(undefined)
  }

  function handleSubmit() {
    const numeric = Number(amount)
    if (!reason.trim() || !Number.isFinite(numeric) || numeric < 0) return
    createMut.mutate(
      {
        employeeId,
        type,
        amount: numeric,
        reason: reason.trim(),
        applicableFrom: from ? toDhakaDateString(from) : undefined,
        applicableTo: to ? toDhakaDateString(to) : undefined,
      },
      {
        onSuccess: () => {
          reset()
          setOpen(false)
        },
      },
    )
  }

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) reset(); setOpen(o) }}>
      <DialogTrigger asChild>
        <Button size='sm'>
          <span className='mr-1'>+</span> Add Earning
        </Button>
      </DialogTrigger>
      <DialogContent className='sm:max-w-[520px]'>
        <DialogHeader>
          <DialogTitle>Add Earning</DialogTitle>
        </DialogHeader>
        <div className='grid gap-4 py-4'>
          <div className='grid gap-2'>
            <Label>Type</Label>
            <Select value={type} onValueChange={(v) => setType(v as EarningType)}>
              <SelectTrigger><SelectValue placeholder='Select type' /></SelectTrigger>
              <SelectContent>
                {EARNING_TYPES.map((t) => (
                  <SelectItem key={t.value} value={t.value}>{t.label}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className='grid gap-2'>
            <Label>Amount (৳)</Label>
            <Input
              type='number'
              min={0}
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              placeholder='0.00'
            />
          </div>
          <div className='grid gap-2'>
            <Label>Reason</Label>
            <Input value={reason} onChange={(e) => setReason(e.target.value)} placeholder='Reason for earning' />
          </div>
          <div className='grid grid-cols-2 gap-3'>
            <div className='grid gap-2'>
              <Label>Applicable From</Label>
              <DatePicker selected={from} onSelect={setFrom} placeholder='Optional' />
            </div>
            <div className='grid gap-2'>
              <Label>Applicable To</Label>
              <DatePicker selected={to} onSelect={setTo} placeholder='Optional' />
            </div>
          </div>
        </div>
        <DialogFooter>
          <Button variant='outline' onClick={() => setOpen(false)}>Cancel</Button>
          <Button
            onClick={handleSubmit}
            disabled={createMut.isPending || !reason.trim() || Number(amount) < 0}
          >
            {createMut.isPending && <EcoMateLoader size='sm' className='mr-1 text-white dark:text-white' />}
            Save Earning
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
