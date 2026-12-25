import { ConfirmDialog } from '@/components/confirm-dialog'
import { type UserResponse } from '../api'
import { useUserMutations } from '../hooks'

type UsersResetMfaDialogProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  currentRow: UserResponse
}

/** Owner-only MFA reset confirm (row action is hidden for non-owners). */
export function UsersResetMfaDialog({
  open,
  onOpenChange,
  currentRow,
}: UsersResetMfaDialogProps) {
  const { resetUserMfa } = useUserMutations()
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={onOpenChange}
      form='users-reset-mfa-form'
      disabled={resetUserMfa.isPending}
      title='Reset two-factor authentication'
      desc={
        <form
          id='users-reset-mfa-form'
          onSubmit={(e) => {
            e.preventDefault()
            resetUserMfa.mutate(currentRow.id, {
              onSuccess: () => onOpenChange(false),
            })
          }}
          className='space-y-4'
        >
          <p>
            Reset two-factor authentication for{' '}
            <span className='font-bold'>{currentRow.email}</span>? Their
            authenticator enrolment and recovery codes will be cleared.
            They will set it up again at next sign-in if policy requires
            or prompts it.
          </p>
        </form>
      }
      confirmText='Reset MFA'
      destructive
    />
  )
}
