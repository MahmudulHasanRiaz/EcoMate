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
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { cn } from '@/lib/utils'
import { useHeaderSlot } from '@/components/layout/use-header-slot'
import {
  formatDuration,
  formatTime,
  type DayStateValue,
  type MyDayState,
} from '../api'
import {
  useMyAttendanceActionMutation,
  useMyAttendanceTodayQuery,
  useAttendanceClockApplicability,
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
    'bg-rose-500/10 text-rose-600/80 dark:text-rose-300/80 border-rose-500/20',
}

const STATE_DOT: Record<DayStateValue, string> = {
  none: 'bg-muted-foreground/50',
  before_work: 'bg-muted-foreground/50',
  working: 'bg-emerald-500',
  on_break: 'bg-amber-500',
  checked_out: 'bg-rose-400/70',
}

const STATE_LABEL: Record<DayStateValue, string> = {
  none: 'Not In',
  before_work: 'Not In',
  working: 'Working',
  on_break: 'On Break',
  checked_out: 'Checked Out',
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

function useNow() {
  const [now, setNow] = useState(() => new Date())
  useEffect(() => {
    const id = setInterval(() => setNow(new Date()), 1000)
    return () => clearInterval(id)
  }, [])
  return now
}

function formatWallClock(now: Date) {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Dhaka',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(now)
}

/** Elapsed as H:MM:SS — always the same shape so the pill never jumps. */
function formatElapsed(totalSeconds: number) {
  const t = Math.max(0, Math.floor(totalSeconds))
  const h = Math.floor(t / 3600)
  const m = Math.floor((t % 3600) / 60)
  const sec = t % 60
  return `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`
}

function ClockSkeleton() {
  return (
    <div
      data-attendance-clock-skeleton
      aria-hidden='true'
      className='h-8 w-[5.25rem] shrink-0 animate-pulse rounded-[12px] border border-border/50 bg-muted/80'
    />
  )
}

function ClockBody() {
  // Applicability = HR entitlement + linked Employee profile + app
  // attendance allowed (shared with the account placement, so the two
  // can never disagree). NOT gated on `permissions`: a staff member with
  // no access preset legitimately has an empty permission list, yet is
  // exactly who this widget exists for.
  const signedIn = useAuthStore((s) => s.auth.isSignedIn)
  const { applicable, employee } = useAttendanceClockApplicability()
  const isEmployee = employee !== null

  const today = useMyAttendanceTodayQuery(isEmployee)
  const mutate = useMyAttendanceActionMutation()
  const now = useNow()
  const clock = formatWallClock(now)

  const day: MyDayState | undefined = today.data
  const state: DayStateValue = day?.state ?? 'none'

  if (!signedIn || applicable === false) return null
  // First visit, answer not known yet (or cached applicable while the
  // day state loads): same-size skeleton, never a wrong-state pill.
  if (applicable === null || !day) return <ClockSkeleton />
  // System mode (MACHINE) or the employee's own method blocks app attendance —
  // hide the control entirely rather than offering a button that cannot work.
  if (day.appAllowed === false) return null

  const actions = actionsFor(state)
  const busy = mutate.isPending
  const shiftMinutes = 480 // 8 hours standard full-time shift
  const workedMinutes = day?.workedMinutes ?? 0
  const progressPct = Math.min(100, Math.round((workedMinutes / shiftMinutes) * 100))

  // Pill time semantics (Boss spec): not-in = wall clock; working = worked
  // elapsed counting up (second precision, anchored at the query fetch so
  // it ticks between the 60s refetches); on break = THIS break counting
  // up from its start; checked out = total worked, static until the next
  // check-in (next day the state resets to not-in and wall clock returns).
  const sinceFetch = today.dataUpdatedAt
    ? Math.max(0, (now.getTime() - today.dataUpdatedAt) / 1000)
    : 0
  const pillTime =
    state === 'working'
      ? formatElapsed((day?.workedSeconds ?? workedMinutes * 60) + sinceFetch)
      : state === 'on_break'
        ? formatElapsed(
            day?.breakStartedAt
              ? (now.getTime() - new Date(day.breakStartedAt).getTime()) / 1000
              : (day?.breakSeconds ?? (day?.breakMinutes ?? 0) * 60) +
                  sinceFetch
          )
        : state === 'checked_out'
          ? formatElapsed(day?.workedSeconds ?? workedMinutes * 60)
          : clock

  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type='button'
          data-attendance-clock
          aria-label={`Attendance: ${STATE_LABEL[state]}`}
          title={`Attendance: ${STATE_LABEL[state]} · ${pillTime}`}
          className={cn(
            // Half-size pill (12px radius: soft, not full-round, so it sits
            // with the rest of the header chrome): icon + time only —
            // status reads from colour alone (working green + pulse,
            // break amber + pulse, day done soft red still, not-in
            // neutral). Same pill in the mobile and desktop header.
            'group inline-flex h-8 w-[5.25rem] shrink-0 items-center justify-center gap-1.5 rounded-[12px] border px-2 text-[11px] font-semibold tabular-nums shadow-2xs transition-all duration-150',
            STATE_TONE[state],
            'hover:brightness-105 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50'
          )}
        >
          <span className='relative flex size-3.5 shrink-0 items-center justify-center'>
            {(state === 'working' || state === 'on_break') && (
              <span
                className={cn(
                  'absolute inline-flex h-full w-full animate-ping rounded-full opacity-40',
                  state === 'working' ? 'bg-emerald-400' : 'bg-amber-400'
                )}
              />
            )}
            <Clock className='relative size-3.5 shrink-0' />
          </span>
          <span>{pillTime}</span>
        </button>
      </PopoverTrigger>

      <PopoverContent
        align='end'
        sideOffset={6}
        collisionPadding={8}
        className='w-[min(360px,calc(100vw-16px))] p-0 overflow-hidden rounded-md border border-border/80 shadow-xl backdrop-blur-xl bg-popover/95'
      >
        {/* Dynamic State Header */}
        <div
          className={cn(
            'px-4 pt-4 pb-3.5 border-b transition-colors',
            state === 'working'
              ? 'bg-gradient-to-br from-emerald-500/15 via-emerald-500/5 to-transparent border-emerald-500/20'
              : state === 'on_break'
              ? 'bg-gradient-to-br from-amber-500/15 via-amber-500/5 to-transparent border-amber-500/20'
              : state === 'checked_out'
              ? 'bg-gradient-to-br from-sky-500/15 via-sky-500/5 to-transparent border-sky-500/20'
              : 'bg-gradient-to-br from-primary/10 via-muted/30 to-transparent border-border/60'
          )}
        >
          <div className='flex items-center justify-between gap-2 mb-2'>
            <span
              className={cn(
                'inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-semibold border shadow-2xs',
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
              {STATE_LABEL[state]}
            </span>

            <div className='flex items-center gap-1.5 px-2 py-0.5 rounded-md bg-background/80 border border-border/60 text-[11px] font-medium tabular-nums text-foreground/80 shadow-2xs'>
              <Clock className='size-3 text-muted-foreground' />
              <span>{clock}</span>
              <span className='text-[10px] text-muted-foreground font-mono'>BST</span>
            </div>
          </div>

          <div>
            <p className='text-sm font-semibold text-foreground flex items-center gap-1.5'>
              {state === 'checked_out' ? 'Checked Out' : STATE_LABEL[state]}
              {day?.checkInAt && state !== 'checked_out' && (
                <span className='font-normal text-muted-foreground text-xs'>
                  since {formatTime(day.checkInAt)}
                </span>
              )}
            </p>
            <p className='mt-0.5 text-xs text-muted-foreground'>
              Worked {formatDuration(day?.workedMinutes ?? 0)} · Break{' '}
              {formatDuration(day?.breakMinutes ?? 0)}
            </p>
          </div>
        </div>

        {/* Popover Body */}
        <div className='p-4 space-y-3.5'>
          {/* Metrics Grid */}
          <div className='grid grid-cols-2 gap-2.5'>
            <div className='p-2.5 rounded-lg border border-border/60 bg-muted/30 flex items-center gap-2.5'>
              <div className='size-8 rounded-lg bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 flex items-center justify-center shrink-0'>
                <Timer className='size-4' />
              </div>
              <div className='min-w-0'>
                <span className='text-[10px] font-medium uppercase tracking-wider text-muted-foreground block'>
                  Worked
                </span>
                <p className='text-sm font-bold tabular-nums text-foreground truncate'>
                  {formatDuration(day?.workedMinutes ?? 0)}
                </p>
              </div>
            </div>

            <div className='p-2.5 rounded-lg border border-border/60 bg-muted/30 flex items-center gap-2.5'>
              <div className='size-8 rounded-lg bg-amber-500/10 text-amber-600 dark:text-amber-400 flex items-center justify-center shrink-0'>
                <Coffee className='size-4' />
              </div>
              <div className='min-w-0'>
                <span className='text-[10px] font-medium uppercase tracking-wider text-muted-foreground block'>
                  Break
                </span>
                <p className='text-sm font-bold tabular-nums text-foreground truncate'>
                  {formatDuration(day?.breakMinutes ?? 0)}
                </p>
              </div>
            </div>
          </div>

          {/* Shift Progress Bar */}
          {state !== 'none' && state !== 'before_work' && (
            <div className='space-y-1.5 pt-0.5'>
              <div className='flex items-center justify-between text-[11px] text-muted-foreground'>
                <span className='flex items-center gap-1 font-medium'>
                  <Sparkles className='size-3 text-amber-500' />
                  Shift Progress (8h)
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
                      ? 'bg-gradient-to-r from-emerald-500 to-teal-400'
                      : 'bg-gradient-to-r from-amber-500 to-amber-400'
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
                    {label}
                  </Button>
                )
              })}
            </div>
          ) : (
            <div className='rounded-lg border border-border/60 bg-muted/30 p-3 text-xs text-muted-foreground flex items-center gap-2.5'>
              <CheckCircle2 className='size-4 text-emerald-600 dark:text-emerald-400 shrink-0' />
              <span>Your attendance for today is complete.</span>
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
              <span>My Attendance & Leaves</span>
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
 * keeps the widget in the bar's flex row (immediately left of the
 * header user menu instead of floating over it) without every page having to
 * render it by hand.
 *
 * Renders nothing unless the account is an employee whose app attendance is
 * currently permitted — no dead buttons, and no wasted header space.
 */
export function AttendanceClock() {
  const slot = useHeaderSlot('[data-attendance-clock-slot]')
  // One live instance, portalled into the header slot at every width:
  // desktop beside the account, mobile as the compact header pill.
  if (!slot) return null
  return createPortal(<ClockBody />, slot)
}
