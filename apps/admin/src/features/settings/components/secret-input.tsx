import { useState } from 'react'
import { Eye, EyeOff } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'

/**
 * Write-only secret field (audit cycle-10): password-type with a
 * show/hide toggle for the value being typed. A stored secret is
 * never echoed back — when `saved` and the field is empty it shows
 * only a masked ••• status chip; typing replaces it, leaving it
 * blank keeps the stored value (server blank=keep).
 */
export function SecretInput({
  id,
  label,
  value,
  onChange,
  onBlur,
  saved = false,
  placeholder,
  disabled = false,
}: {
  id?: string
  label: string
  value: string
  onChange: (value: string) => void
  onBlur?: () => void
  /** A secret is already stored server-side (value itself unknown). */
  saved?: boolean
  placeholder?: string
  disabled?: boolean
}) {
  const [visible, setVisible] = useState(false)
  const showSavedChip = saved && value === ''
  return (
    <div className='min-w-0 space-y-2'>
      <div className='flex items-center gap-2'>
        <Label htmlFor={id}>{label}</Label>
        {showSavedChip ? (
          <span className='inline-flex items-center rounded-[4px] bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground'>
            ••• Saved
          </span>
        ) : null}
      </div>
      <div className='flex gap-2'>
        <Input
          id={id}
          type={visible ? 'text' : 'password'}
          autoComplete='new-password'
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onBlur={onBlur}
          placeholder={showSavedChip ? '•••••••• (stored)' : placeholder}
          disabled={disabled}
          className='min-w-0 font-mono'
        />
        <Button
          type='button'
          variant='outline'
          size='icon'
          className='shrink-0 rounded-[4px]'
          aria-label={visible ? 'Hide secret' : 'Show secret'}
          onClick={() => setVisible((v) => !v)}
          disabled={disabled}
        >
          {visible ? <EyeOff className='h-4 w-4' /> : <Eye className='h-4 w-4' />}
        </Button>
      </div>
    </div>
  )
}
