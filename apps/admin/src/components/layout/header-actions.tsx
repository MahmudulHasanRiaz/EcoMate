import { Link } from '@tanstack/react-router'
import { CircleHelp, CreditCard, Moon, Sun } from 'lucide-react'
import { cn } from '@/lib/utils'
import { useAdminLanguage } from '@/lib/language'
import { useTheme } from '@/context/theme-provider'
import { usePanel } from '@/context/panel-provider'
import { useAuthStore } from '@/stores/auth-store'
import { useAttendanceClockApplicability } from '@/features/hr-attendance/hooks'
import { useEntitlementsStore } from '@/stores/entitlements-store'
import { Button } from '@/components/ui/button'
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/tooltip'

/**
 * Header utility cluster, identical in every workspace (cycle-7 lane A).
 * Below sm the theme/help icons defer to the account menu (Theme
 * submenu + Help item): at 360px menu+search+org+language+bell+
 * clock/account cannot all fit at 40px targets without clipping.
 * EN | বাংলা pill, theme toggle, help, billing. Language/theme used to
 * hide two clicks deep in the account submenu; billing/help had no
 * header entry at all. Billing is permission-gated exactly like the
 * sidebar entry (absent = hidden, never locked). Help opens the
 * current panel's Help Center.
 */
export function HeaderActions() {
  const { language, setLanguage } = useAdminLanguage()
  const { resolvedTheme, setTheme } = useTheme()
  const { activePanel } = usePanel()
  const user = useAuthStore((s) => s.auth.user)
  const permissions = user?.permissions ?? []
  const { employee, hasHr } = useAttendanceClockApplicability()
  // Boss rule: Owner/Super Admin + Admin always; anyone else only
  // with HR entitlement + linked employee profile + billing access
  // granted through that profile. Hidden for everyone else.
  const canOpenBilling =
    user?.role === 'superadmin' ||
    user?.role === 'admin' ||
    (hasHr && !!employee &&
      (permissions.includes('view_billing') ||
        permissions.includes('manage_billing')))
  const helpTo =
    activePanel === 'monitoring' ? '/mon/help-center' : '/op/help-center'
  const dark = resolvedTheme === 'dark'

  return (
    <TooltipProvider delayDuration={200}>
      <div className='flex shrink-0 items-center gap-0.5 sm:gap-1.5'>
        {/* Language names are never translated (data-no-translate): the
            pill itself is the one place both scripts legitimately sit
            side by side. */}
        <div
          data-no-translate
          role='group'
          aria-label='Language'
          className='hidden h-10 shrink-0 items-center rounded-md border border-border/70 p-0.5 sm:flex sm:h-8'
        >
          {(
            [
              { value: 'en', label: 'EN' },
              { value: 'bn', label: 'বাংলা' },
            ] as const
          ).map(({ value, label }) => (
            <button
              key={value}
              type='button'
              aria-pressed={language === value}
              onClick={() => setLanguage(value)}
              className={cn(
                'h-full min-w-9 rounded-[4px] px-1.5 text-[11px] font-semibold transition-colors focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring sm:min-w-0 sm:px-2',
                language === value
                  ? 'bg-primary-soft text-primary-ink'
                  : 'text-muted-foreground hover:text-foreground'
              )}
            >
              {label}
            </button>
          ))}
        </div>

        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              type='button'
              variant='ghost'
              size='icon'
              aria-label={dark ? 'Light theme' : 'Dark theme'}
              title={dark ? 'Light theme' : 'Dark theme'}
              className='hidden size-8 shrink-0 rounded-md transition-transform duration-150 ease-out active:scale-[0.97] sm:inline-flex'
              onClick={() => setTheme(dark ? 'light' : 'dark')}
            >
              {dark ? (
                <Sun className='size-4' aria-hidden />
              ) : (
                <Moon className='size-4' aria-hidden />
              )}
            </Button>
          </TooltipTrigger>
          <TooltipContent>{dark ? 'Light theme' : 'Dark theme'}</TooltipContent>
        </Tooltip>

        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              asChild
              variant='ghost'
              size='icon'
              className='hidden size-8 shrink-0 rounded-md sm:inline-flex'
            >
              <Link to={helpTo} aria-label='Help' title='Help'>
                <CircleHelp className='size-4' aria-hidden />
              </Link>
            </Button>
          </TooltipTrigger>
          <TooltipContent>Help</TooltipContent>
        </Tooltip>

        {canOpenBilling && (
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                asChild
                variant='ghost'
                size='icon'
                className='hidden size-8 shrink-0 rounded-md sm:inline-flex'
              >
                <Link
                  to='/mon/subscription'
                  aria-label='Billing & Plan'
                  title='Billing & Plan'
                >
                  <CreditCard className='size-4' aria-hidden />
                </Link>
              </Button>
            </TooltipTrigger>
            <TooltipContent>Billing &amp; Plan</TooltipContent>
          </Tooltip>
        )}
      </div>
    </TooltipProvider>
  )
}
