import { useNavigate, useLocation } from '@tanstack/react-router'
import { useAuthStore } from '@/stores/auth-store'
import { authClient } from '@/lib/better-auth-client'
import { ConfirmDialog } from '@/components/confirm-dialog'

interface SignOutDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
}

/**
 * Closed dialogs render nothing and, importantly, do not call router
 * hooks. HeaderUserMenu is mounted in the shell (and in isolated
 * component tests) even when sign-out is not being used; requiring a
 * RouterProvider merely to render the closed menu made unrelated
 * header/attendance tests fail. The inner dialog mounts only on open,
 * inside the real authenticated router.
 */
export function SignOutDialog({ open, onOpenChange }: SignOutDialogProps) {
  if (!open) return null
  return <OpenSignOutDialog onOpenChange={onOpenChange} />
}

function OpenSignOutDialog({
  onOpenChange,
}: Pick<SignOutDialogProps, 'onOpenChange'>) {
  const navigate = useNavigate()
  const location = useLocation()
  const { auth } = useAuthStore()

  const handleSignOut = async () => {
    try {
      await authClient.signOut()
    } catch {
      // ignore errors on logout
    }
    auth.reset()
    navigate({
      to: '/sign-in',
      search: { redirect: location.href },
      replace: true,
    })
  }

  return (
    <ConfirmDialog
      open
      onOpenChange={onOpenChange}
      title='Sign out'
      desc='Are you sure you want to sign out? You will need to sign in again to access your account.'
      confirmText='Sign out'
      destructive
      handleConfirm={handleSignOut}
      className='sm:max-w-sm'
    />
  )
}
