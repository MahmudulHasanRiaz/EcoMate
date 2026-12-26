import { Link } from '@tanstack/react-router'
import { Bell } from 'lucide-react'
import { useEntitlementsStore } from '@/stores/entitlements-store'
import { Button } from '@/components/ui/button'
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/tooltip'

/**
 * Header notification bell — one entry point on every page, beside the
 * account menu. Absent = hidden: without the admin_notifications
 * feature there is no bell at all (never a locked/disabled one).
 */
export function HeaderNotifications() {
  const features = useEntitlementsStore((s) => s.features)
  const canView =
    features.includes('*') || features.includes('admin_notifications')
  if (!canView) return null

  return (
    <TooltipProvider delayDuration={200}>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            asChild
            variant='ghost'
            size='icon'
            className='size-8 shrink-0 rounded-md'
          >
            <Link to='/mon/notifications' aria-label='Notifications' title='Notifications'>
              <Bell className='size-4' aria-hidden />
            </Link>
          </Button>
        </TooltipTrigger>
        <TooltipContent>Notifications</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  )
}
