import { useEffect, useState } from 'react'
import { Link } from '@tanstack/react-router'
import {
  ArrowUpRight,
  CheckCircle2,
  Clock,
  Coffee,
  LogIn,
  LogOut,
  Sparkles,
  Timer,
} from 'lucide-react'
import { EcoMateLoader } from '@/assets/ecomate-loader'
import { createPortal } from 'react-dom'
import { useAuthStore } from '@/stores/auth-store'
import { useAdminLanguage } from '@/lib/language'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { cn } from '@/lib/utils'
import {
  formatDuration,
  formatTime,
  liveDayMinutes,
  type DayStateValue,
  type MyDayState,
} from '../api'
import {
  useMyAttendanceActionMutation,
  useMyAttendanceTodayQuery,
  useMyHrProfileQuery,
  type MyAttendanceAction,
} from '../hooks'

/**
 * State styling with WCAG AA accessible contrast for light and dark themes.
 */
const STATE_TONE: Record<DayStateValue, string> = {
  none: 'bg-muted/80 text-muted-foreground border-border/50',
  before_work: 'bg-muted/80 text-muted-foreground border-border/50',
  working:
    'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30',
  on_break:
    'bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/30',
  checked_out:
    'bg-sky-500/15 text-sky-700 dark:text-sky-300 border-sky-500/30',
}

const STATE_DOT: Record<DayStateValue, string> = {
  none: 'bg-muted-foreground/50',
  before_work: 'bg-muted-foreground/50',
  working: 'bg-emerald-500',
  on_break: 'bg-amber-500',
  checked_out: 'bg-sky-500',
}

const STATE_LABEL: Record<DayStateValue, string> = {
  none: 'Not In',
  before_work: 'Not In',
  working: 'Working',
  on_break: 'On Break',
  checked_out: 'Checked Out',
}

const STATE_LABEL_BN: Record<DayStateValue, string> = {
  none: 'চেক ইন হয়নি',
  before_work: 'চেক ইন হয়নি',
  working: 'কাজ চলছে',
  on_break: 'বিরতিতে আছেন',
  checked_out: 'চেক আউট হয়েছে',
}

const ACTION_LABEL_BN: Record<MyAttendanceAction, string> = {
  checkIn: 'চেক ইন',
  breakStart: 'বিরতি শুরু',
  breakEnd: 'বিরতি শেষ',
  checkOut: 'চেক আউট',
}

/**
 * The button set is derived purely from the day state, mirroring the storefront
 * HR section so both surfaces behave identically.
 */
function actionsFor(state: DayStateValue): MyAttendanceAction[] {
  switch (state) {
    case 'working':
      return ['breakStart', 'checkOut']
    case 'on_break':
      return ['breakEnd']
    case 'checked_out':
      return []
    case 'none':
    case 'before_work':
    default:
      return ['checkIn']
  }
}

const ACTION_META: Record<
  MyAttendanceAction,
  { label: string; icon: typeof LogIn; variant: 'default' | 'outline' }
> = {
  checkIn: { label: 'Check In', icon: LogIn, variant: 'default' },
  breakStart: { label: 'Start Break', icon: Coffee, variant: 'outline' },
  breakEnd: { label: 'End Break', icon: Coffee, variant: 'default' },
  checkOut: { label: 'Check Out', icon: LogOut, variant: 'outline' },
}

function useDhakaClock() {
  const [now, setNow] = useState(() => new Date())
  useEffect(() => {
    const id = setInterval(() => setNow(new Date()), 1000)
    return () => clearInterval(id)
  }, [])
  // 12h everywhere — header and popover must agree (audit 2026-12-26:
  // 24h header vs 12h "since" popover). Same shape as formatTime.
  const label = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Dhaka',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  }).format(now)
  return { now, label }
}

function useHeaderSlot(): HTMLElement | null {
  const [slot, setSlot] = useState<HTMLElement | null>(null)
  useEffect(() => {
    // The <Header> that owns the placeholder mounts with the current route, so
    // the lookup has to re-run after every navigation — not just on mount.
    const id = setInterval(() => {
      setSlot((prev) => {
        if (prev?.isConnected) return prev
        return document.querySelector<HTMLElement>('[data-attendance-clock-slot]')
      })
    }, 250)
    return () => clearInterval(id)
  }, [])
  return slot
}

function ClockBody() {
  // Gate on the employee link alone, NOT on `permissions`: a staff member with
  // no access preset legitimately has an empty permission list, yet is exactly
  // who this widget exists for. The /hr/my endpoints are role-guarded
  // server-side, and a 404 from the profile probe means "not an employee".
  const signedIn = useAuthStore((s) => s.auth.isSignedIn)
  const profile = useMyHrProfileQuery(signedIn)
  const isEmployee = profile.data !== null && profile.isSuccess

  const today = useMyAttendanceTodayQuery(isEmployee)
  const mutate = useMyAttendanceActionMutation()
  const { now, label: clock } = useDhakaClock()
  const bn = useAdminLanguage().language === 'bn'
  const stateLabel = (s: DayStateValue) => (bn ? STATE_LABEL_BN[s] : STATE_LABEL[s])

  const day: MyDayState | undefined = today.data
  // Never index the label/tone maps with an unrecognised state string: a
  // backend value outside DayStateValue (e.g. the old Rust
  // "not_checked_in") rendered a blank chip — "Attendance: undefined".
  const state: DayStateValue =
    day?.state && STATE_LABEL[day.state] ? day.state : 'none'

  // Until today's state is known (loading or failed), render nothing rather
  // than a blind "Not In" chip with a live Check In button. The 30s refetch
  // interval recovers an errored query without user action.
  if (!signedIn || !isEmployee || today.isPending || today.isError) return null
  // System mode (MACHINE) or the employee's own method blocks app attendance —
  // hide the control entirely rather than offering a button that cannot work.
  if (day && day.appAllowed === false) return null

  const actions = actionsFor(state)
  const busy = mutate.isPending
  const shiftMinutes = day?.scheduledMinutes ?? null
  // Elapsed from the clock-in timestamp, ticking with `now` — server
  // totals alone showed 4h 9m for a 1:40 PM start at 23:50.
  const { workedMinutes, breakMinutes } = liveDayMinutes(day, now)
  const progressPct = shiftMinutes ? Math.min(100, Math.round((workedMinutes / shiftMinutes) * 100)) : 0

  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type='button'
          aria-label='Attendance clock'
          className={cn(
            'group inline-flex h-10 shrink-0 items-center gap-1.5 sm:h-8 sm:gap-2 rounded-md px-1.5 sm:px-2 text-xs',
            'border border-transparent transition-all duration-150',
            'hover:bg-accent/80 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50'
          )}
        >
          <div className='hidden items-center gap-1 text-[11px] font-medium tabular-nums text-muted-foreground group-hover:text-foreground transition-colors min-[420px]:flex'>
            <Clock className='size-3 shrink-0 text-muted-foreground/70' />
            <span>{clock}</span>
          </div>

          <span className='hidden h-3 w-px bg-border/60 min-[420px]:block' />

          <span
            className={cn(
              'inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-semibold border transition-colors shadow-2xs',
              STATE_TONE[state]
            )}
          >
            {state === 'working' ? (
              <span className='relative flex size-2 items-center justify-center'>
                <span className='absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-75' />
                <span className='relative inline-flex size-1.5 rounded-full bg-emerald-500' />
              </span>
            ) : state === 'on_break' ? (
              <span className='relative flex size-2 items-center justify-center'>
                <span className='absolute inline-flex h-full w-full animate-ping rounded-full bg-amber-400 opacity-75' />
                <span className='relative inline-flex size-1.5 rounded-full bg-amber-500' />
              </span>
            ) : (
              <span className={cn('size-1.5 rounded-full', STATE_DOT[state])} />
            )}
            {stateLabel(state)}
          </span>
        </button>
      </PopoverTrigger>

      <PopoverContent
        align='end'
        sideOffset={6}
        collisionPadding={8}
        className='w-[min(320px,calc(100vw-16px))] sm:w-[360px] p-0 overflow-hidden rounded-[6px] border border-border/80 shadow-2xl backdrop-blur-xl bg-popover/95'
      >
        {/* One state line only: the chip already carries state + time,
            the metrics grid below carries worked/break. */}
        <div className='border-b border-border/60 px-4 pb-3 pt-4'>
          <p className='flex flex-wrap items-center gap-x-2 gap-y-1 text-sm font-semibold text-foreground'>
            <span className={cn('size-2 shrink-0 rounded-full', STATE_DOT[state])} aria-hidden />
            {stateLabel(state)}
            {day?.checkInAt && state !== 'checked_out' && (
              <span className='text-xs font-normal tabular-nums text-muted-foreground'>
                {bn ? 'শুরু' : 'since'} {formatTime(day.checkInAt)}
              </span>
            )}
          </p>
          {(day?.shiftName || day?.shiftStart) && (
            <p className='mt-1 text-xs tabular-nums text-muted-foreground'>
              {[day.shiftName, day.shiftStart && day.shiftEnd ? `${formatTime(day.shiftStart)} – ${formatTime(day.shiftEnd)}` : null]
                .filter(Boolean)
                .join(' · ')}
            </p>
          )}
        </div>

        {/* Popover Body */}
        <div className='p-4 space-y-3.5'>
          {/* Metrics Grid */}
          <div className='grid grid-cols-2 gap-2.5'>
            <div className='p-2.5 rounded-[4px] border border-border/60 bg-muted/30 flex items-center gap-2.5'>
              <div className='size-8 rounded-[4px] bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 flex items-center justify-center shrink-0'>
                <Timer className='size-4' />
              </div>
              <div className='min-w-0'>
                <span className='text-[10px] font-medium uppercase tracking-wider text-muted-foreground block'>
                  {bn ? 'কাজ' : 'Worked'}
                </span>
                <p className='text-sm font-bold tabular-nums text-foreground truncate'>
                  {formatDuration(workedMinutes)}
                </p>
              </div>
            </div>

            <div className='p-2.5 rounded-[4px] border border-border/60 bg-muted/30 flex items-center gap-2.5'>
              <div className='size-8 rounded-[4px] bg-amber-500/10 text-amber-600 dark:text-amber-400 flex items-center justify-center shrink-0'>
                <Coffee className='size-4' />
              </div>
              <div className='min-w-0'>
                <span className='text-[10px] font-medium uppercase tracking-wider text-muted-foreground block'>
                  {bn ? 'বিরতি' : 'Break'}
                </span>
                <p className='text-sm font-bold tabular-nums text-foreground truncate'>
                  {formatDuration(breakMinutes)}
                </p>
              </div>
            </div>
          </div>

          {/* Shift Progress Bar */}
          {shiftMinutes != null && state !== 'none' && state !== 'before_work' && (
            <div className='space-y-1.5 pt-0.5'>
              <div className='flex items-center justify-between text-[11px] text-muted-foreground'>
                <span className='flex items-center gap-1 font-medium'>
                  <Sparkles className='size-3 text-amber-500' />
                  {bn ? 'শিফট' : 'Shift'} ({formatDuration(shiftMinutes)})
                </span>
                <span className='font-semibold tabular-nums text-foreground'>
                  {progressPct}%
                </span>
              </div>
              <div className='h-1.5 w-full bg-muted/80 rounded-full overflow-hidden'>
                <div
                  className={cn(
                    'h-full rounded-full transition-all duration-500',
                    state === 'working' || state === 'checked_out'
                      ? 'bg-emerald-500'
                      : 'bg-amber-500'
                  )}
                  style={{ width: `${progressPct}%` }}
                />
              </div>
            </div>
          )}

          {/* Action Buttons */}
          {actions.length > 0 ? (
            <div className='flex flex-wrap gap-2 pt-1'>
              {actions.map((action) => {
                const { label, icon: Icon, variant } = ACTION_META[action]
                const isCheckIn = action === 'checkIn'
                const isBreakStart = action === 'breakStart'
                const isBreakEnd = action === 'breakEnd'
                const isCheckOut = action === 'checkOut'

                return (
                  <Button
                    key={action}
                    size='sm'
                    variant={variant}
                    disabled={busy}
                    onClick={() => mutate.mutate(action)}
                    className={cn(
                      'transition-all duration-150 font-medium active:scale-[0.98]',
                      isCheckIn &&
                        'w-full h-10 bg-emerald-600 hover:bg-emerald-700 text-white shadow-xs text-sm',
                      isBreakEnd &&
                        'w-full h-10 bg-amber-600 hover:bg-amber-700 text-white shadow-xs text-sm',
                      isBreakStart &&
                        'flex-1 h-9 border-amber-500/30 text-amber-700 dark:text-amber-400 hover:bg-amber-500/10',
                      isCheckOut &&
                        'flex-1 h-9 border-rose-500/30 text-rose-700 dark:text-rose-400 hover:bg-rose-500/10'
                    )}
                  >
                    {busy && mutate.variables === action ? (
                      <EcoMateLoader size='sm' className='mr-1.5' />
                    ) : (
                      <Icon className='h-4 w-4 mr-1.5' />
                    )}
                    {bn ? ACTION_LABEL_BN[action] : label}
                  </Button>
                )
              })}
            </div>
          ) : (
            <div className='rounded-[4px] border border-border/60 bg-muted/30 p-3 text-xs text-muted-foreground flex items-center gap-2.5'>
              <CheckCircle2 className='size-4 text-emerald-600 dark:text-emerald-400 shrink-0' />
              <span>{bn ? 'আজকের উপস্থিতি সম্পূর্ণ।' : 'Your attendance for today is complete.'}</span>
            </div>
          )}

          {/* Footer Quick Links */}
          <div className='pt-2 border-t border-border/50 flex items-center justify-between text-[11px] text-muted-foreground'>
            <span className='flex items-center gap-1.5'>
              <span className='size-1.5 rounded-full bg-emerald-500' />
              Asia/Dhaka
            </span>
            <Link
              to='/op/my-profile'
              className='inline-flex items-center gap-1 font-medium text-primary hover:underline hover:text-primary/80 transition-colors'
            >
              <span>{bn ? 'আমার উপস্থিতি ও ছুটি' : 'My Attendance & Leaves'}</span>
              <ArrowUpRight className='size-3' />
            </Link>
          </div>
        </div>
      </PopoverContent>
    </Popover>
  )
}

/**
 * Global attendance clock. Mounted once in the app shell, then portalled into
 * every page's <Header> via a placeholder the header renders itself — that
 * keeps the widget in the bar's flex row (so it sits beside the theme switch
 * and profile menu instead of floating over them) without every page having to
 * render it by hand.
 *
 * Renders nothing unless the account is an employee whose app attendance is
 * currently permitted — no dead buttons, and no wasted header space.
 */
export function AttendanceClock() {
  const slot = useHeaderSlot()
  if (!slot) return null
  return createPortal(<ClockBody />, slot)
}