import { useEffect, useState } from 'react'
import { EcoMateLoader } from '@/assets/ecomate-loader'
import { RotateCcw, LogIn, LogOut, Coffee, CircleAlert } from 'lucide-react'
import { useQuery } from '@tanstack/react-query'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Link } from '@tanstack/react-router'
import { Label } from '@/components/ui/label'
import { SearchableSelect } from '@/components/ui/searchable-select'
import { DatePicker } from '@/components/date-picker'
import { employeesApi, employeeLabel, isSyntheticEmployee, type EmployeeResponse } from '@/features/employees/api'
import {
  ATTENDANCE_METHOD_LABELS,
  ATTENDANCE_STATUS_BADGE,
  ATTENDANCE_STATUS_LABELS,
  dhakaTodayDate,
  formatDuration,
  liveDayMinutes,
  formatTime,
  toDateKey,
  type AttendanceMethod,
  type AttendanceStatus,
  type DayStateValue,
  hrAttendanceApi,
} from '../api'
import { formatDhakaDate } from '@/lib/dhaka-time'
import {
  useTodayStateQuery,
  useCheckInMutation,
  useBreakStartMutation,
  useBreakEndMutation,
  useCheckOutMutation,
  useAttendanceHistoryQuery,
} from '../hooks'
import { MissingCheckoutBadge, CloseSessionAction } from './close-session'

const METHOD_TONE: Record<AttendanceMethod, string> = {
  APP: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300',
  MACHINE: 'bg-blue-100 text-blue-700 dark:bg-blue-900/40 dark:text-blue-300',
  NONE: 'bg-rose-100 text-rose-700 dark:bg-rose-900/40 dark:text-rose-300',
}

const MAIN_TONE: Record<DayStateValue, string> = {
  none: 'bg-slate-100 text-slate-700 dark:bg-slate-800/60 dark:text-slate-300',
  before_work: 'bg-slate-100 text-slate-700 dark:bg-slate-800/60 dark:text-slate-300',
  working: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300',
  on_break: 'bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300',
  checked_out: 'bg-blue-100 text-blue-700 dark:bg-blue-900/40 dark:text-blue-300',
}

export function TodayState({
  employeeId,
  onEmployeeIdChange,
  hideEmployeeSelect = false,
}: {
  employeeId: string
  onEmployeeIdChange: (id: string) => void
  hideEmployeeSelect?: boolean
}) {
  const [date, setDate] = useState<Date>(() => dhakaTodayDate())
  const dateKey = toDateKey(date)

  const { data: employees, isLoading: employeesLoading } = useQuery({
    queryKey: ['employees', 'hr-attendance-today-picker'],
    queryFn: () => employeesApi.listAll(),
  })

  const realEmployees = (employees || []).filter(
    (e: EmployeeResponse) => !isSyntheticEmployee(e),
  )
  // Today's roster: every employee with their day status, visible
  // without picking someone first (cycle-8: selection was demanded).
  const { data: rosterRows } = useQuery({
    queryKey: ['hr-attendance-roster', dateKey],
    queryFn: () =>
      hrAttendanceApi
        .listAttendance({ date: dateKey, page: 1, perPage: 100 })
        .then((r) => r.data.data),
    enabled: !hideEmployeeSelect,
  })
  const rosterStatus = new Map(
    (rosterRows ?? []).map((r) => [r.employeeId, r.status]),
  )
  // Default the picker to the first employee instead of an empty state.
  useEffect(() => {
    if (!employeeId && !hideEmployeeSelect && realEmployees.length > 0) {
      onEmployeeIdChange(realEmployees[0].id)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [employeeId, hideEmployeeSelect, employees])

  const selected = realEmployees.find((e: EmployeeResponse) => e.id === employeeId)

  const today = useTodayStateQuery(employeeId, dateKey)
  const { data: history } = useAttendanceHistoryQuery(employeeId, dateKey, dateKey)
  const dayRow = Array.isArray(history) ? history[0] : undefined

  const checkInMut = useCheckInMutation()
  const breakStartMut = useBreakStartMutation()
  const breakEndMut = useBreakEndMutation()
  const checkOutMut = useCheckOutMutation()

  const state: DayStateValue = today.data?.state ?? 'none'

  // Re-render each minute so Working elapsed counts up from the
  // clock-in timestamp instead of sitting on stale server totals
  // (HR showed 0m worked while Working — audit 2026-12-26).
  const [now, setNow] = useState(() => new Date())
  useEffect(() => {
    if (state !== 'working' && state !== 'on_break') return
    const id = setInterval(() => setNow(new Date()), 30_000)
    return () => clearInterval(id)
  }, [state])

  function renderBody() {
    if (!employeeId) {
      return (
        <div className='flex items-center gap-2 py-10 text-sm text-muted-foreground'>
          <CircleAlert className='h-4 w-4' /> Select an employee to view today's attendance state.
        </div>
      )
    }
    if (today.isLoading) {
      return (
        <div className='flex justify-center py-10'>
          <EcoMateLoader size='sm' />
        </div>
      )
    }
    if (today.isError) {
      return (
        <div className='flex flex-col items-center gap-3 py-10 text-center'>
          <p className='text-sm text-muted-foreground'>Could not load today's attendance state.</p>
          <Button variant='outline' size='sm' onClick={() => today.refetch()}>
            <RotateCcw className='h-4 w-4 mr-1' /> Retry
          </Button>
        </div>
      )
    }

    const { workedMinutes: worked, breakMinutes: broken } = liveDayMinutes(
      today.data,
      now,
    )
    const missing = today.data?.missingCheckout ?? false

    switch (state) {
      case 'working': {
        const pending = breakStartMut.isPending || checkOutMut.isPending
        return (
          <div className='flex flex-col gap-4 py-4'>
            <div>
              <span className={`inline-block rounded-md px-3 py-1.5 text-sm font-semibold ${MAIN_TONE.working}`}>
                Working
              </span>
              {missing && <MissingCheckoutBadge />}
              <p className='mt-3 text-sm text-muted-foreground'>
                Since <span className='font-medium text-foreground'>{formatTime(today.data?.checkInAt)}</span> ·
                Worked {formatDuration(worked)} · Break {formatDuration(broken)}
              </p>
            </div>
            <div className='flex flex-wrap gap-2'>
              <Button size='sm' disabled={breakStartMut.isPending} onClick={() => breakStartMut.mutate(employeeId)}>
                {breakStartMut.isPending && <EcoMateLoader size='sm' />}
                <Coffee className='h-4 w-4 mr-1.5' /> Start Break
              </Button>
              <Button
                size='sm'
                variant='outline'
                disabled={pending || checkOutMut.isPending}
                onClick={() => checkOutMut.mutate({ employeeId })}
              >
                {checkOutMut.isPending && <EcoMateLoader size='sm' />}
                <LogOut className='h-4 w-4 mr-1.5' /> Check Out
              </Button>
              {missing && dayRow?.id && <CloseSessionAction dayId={dayRow.id} />}
            </div>
          </div>
        )
      }
      case 'on_break': {
        return (
          <div className='flex flex-col gap-4 py-4'>
            <div>
              <span className={`inline-block rounded-md px-3 py-1.5 text-sm font-semibold ${MAIN_TONE.on_break}`}>
                On Break
              </span>
              {missing && <MissingCheckoutBadge />}
              <p className='mt-3 text-sm text-muted-foreground'>
                Worked {formatDuration(worked)} · Break so far {formatDuration(broken)}
              </p>
            </div>
            <div className='flex flex-wrap gap-2'>
              <Button size='sm' disabled={breakEndMut.isPending} onClick={() => breakEndMut.mutate(employeeId)}>
                {breakEndMut.isPending && <EcoMateLoader size='sm' />}
                <Coffee className='h-4 w-4 mr-1.5' /> End Break
              </Button>
              {missing && dayRow?.id && <CloseSessionAction dayId={dayRow.id} />}
            </div>
          </div>
        )
      }
      case 'checked_out': {
        const status: AttendanceStatus | undefined = dayRow?.status
        return (
          <div className='flex flex-col gap-4 py-4'>
            <div className='flex items-center gap-3'>
              <span className={`inline-block rounded-md px-3 py-1.5 text-sm font-semibold ${MAIN_TONE.checked_out}`}>
                Checked Out
              </span>
              {status && (
                <Badge className={`border-transparent ${ATTENDANCE_STATUS_BADGE[status]}`}>
                  {ATTENDANCE_STATUS_LABELS[status]}
                </Badge>
              )}
            </div>
            <p className='text-sm text-muted-foreground'>
              In {formatTime(today.data?.checkInAt)} · Out {formatTime(today.data?.checkOutAt)} · Worked{' '}
              {formatDuration(worked)} · Break {formatDuration(broken)}
            </p>
          </div>
        )
      }
      case 'before_work':
      case 'none':
      default: {
        return (
          <div className='flex flex-col gap-4 py-4'>
            <div>
              <span className={`inline-block rounded-md px-3 py-1.5 text-sm font-semibold ${MAIN_TONE.before_work}`}>
                Not Checked In
              </span>
              <p className='mt-3 text-sm text-muted-foreground'>
                No attendance session is open for {formatDhakaDate(dateKey)}.
              </p>
            </div>
            <div className='flex flex-wrap gap-2'>
              <Button size='sm' disabled={checkInMut.isPending} onClick={() => checkInMut.mutate({ employeeId })}>
                {checkInMut.isPending && <EcoMateLoader size='sm' />}
                <LogIn className='h-4 w-4 mr-1.5' /> Check In
              </Button>
            </div>
          </div>
        )
      }
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Today's State</CardTitle>
      </CardHeader>
      <CardContent className='grid gap-4'>
        <div className='grid gap-3 sm:grid-cols-2 lg:grid-cols-3'>
          {!hideEmployeeSelect && (
            <div className='grid gap-2'>
              <Label>Employee</Label>
              <SearchableSelect
                value={employeeId || undefined}
                onChange={onEmployeeIdChange}
                options={realEmployees.map((e: EmployeeResponse) => ({
                  id: e.id,
                  label: employeeLabel(e.employeeId, e.betterAuthUser?.name),
                }))}
                placeholder='Select employee'
                searchPlaceholder='Search employees…'
                emptyMessage='No employees found'
                loading={employeesLoading}
              />
            </div>
          )}
          <div className='grid gap-2'>
            <Label>Date</Label>
            <DatePicker selected={date} onSelect={(d) => d && setDate(d)} placeholder='Pick date' />
          </div>
          {selected?.attendanceMethod && (
            <div className='grid gap-2'>
              <Label>Mode</Label>
              <div>
                <span
                  className={`inline-block rounded-full px-2.5 py-1 text-xs font-semibold ${
                    METHOD_TONE[selected.attendanceMethod]
                  }`}
                >
                  {ATTENDANCE_METHOD_LABELS[selected.attendanceMethod]}
                </span>
              </div>
            </div>
          )}
        </div>
        {!hideEmployeeSelect &&
          (employeesLoading ? null : realEmployees.length === 0 ? (
            <div className='flex items-center gap-3 py-4 text-sm text-muted-foreground'>
              No employees yet.
              <Button size='sm' asChild>
                <Link to='/hr/employees'>Add employee</Link>
              </Button>
            </div>
          ) : (
            <ul className='divide-y divide-border/60 rounded-[4px] border' aria-label="Today's roster">
              {realEmployees.map((e: EmployeeResponse) => {
                const status = rosterStatus.get(e.id)
                return (
                  <li key={e.id}>
                    <button
                      type='button'
                      onClick={() => onEmployeeIdChange(e.id)}
                      aria-pressed={e.id === employeeId}
                      className={`flex w-full items-center justify-between gap-3 px-3 py-2 text-left text-sm transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                        e.id === employeeId ? 'bg-muted/60 font-medium' : ''
                      }`}
                    >
                      <span className='min-w-0 truncate'>
                        {employeeLabel(e.employeeId, e.betterAuthUser?.name)}
                      </span>
                      {status ? (
                        <Badge className={`shrink-0 border-transparent ${ATTENDANCE_STATUS_BADGE[status]}`}>
                          {ATTENDANCE_STATUS_LABELS[status]}
                        </Badge>
                      ) : (
                        <Badge variant='outline' className='shrink-0 text-muted-foreground'>
                          Not Checked In
                        </Badge>
                      )}
                    </button>
                  </li>
                )
              })}
            </ul>
          ))}
        {renderBody()}
      </CardContent>
    </Card>
  )
}
