import { ConfirmDialog } from '@/components/confirm-dialog'
import { useUnsavedChangesGuard } from '@/lib/use-unsaved-changes-guard'

/**
 * Drop into a settings/form page: blocks in-app navigation and tab
 * close while `isDirty`, with a leave/stay confirm.
 */
export function UnsavedChangesGuard({ isDirty }: { isDirty: boolean }) {
  const blocker = useUnsavedChangesGuard(isDirty)
  return (
    <ConfirmDialog
      open={blocker.status === 'blocked'}
      onOpenChange={(open) => {
        if (!open) blocker.reset?.()
      }}
      title='Unsaved changes'
      desc='You have unsaved changes. Leave without saving?'
      cancelBtnText='Stay'
      confirmText='Leave'
      destructive
      handleConfirm={() => blocker.proceed?.()}
    />
  )
}
