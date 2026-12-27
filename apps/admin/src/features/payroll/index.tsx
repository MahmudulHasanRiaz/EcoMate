import { useState } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { Plus, CheckCircle, FileText, X, AlertCircle, RefreshCw } from 'lucide-react'

import { EcoMateLoader } from '@/assets/ecomate-loader'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { ProfileDropdown } from '@/components/profile-dropdown'
import { GlobalSearchBar } from '@/components/global-search-bar'
import { ThemeSwitch } from '@/components/theme-switch'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { Label } from '@/components/ui/label'
import { Input } from '@/components/ui/input'
import { Table, TableHeader, TableRow, TableHead, TableBody, TableCell } from '@/components/ui/table'
import { DataTablePagination } from '@/components/data-table-pagination'
import { formatDhakaDate } from '@/lib/dhaka-time'
import { classifyApiError } from '@/lib/api-error'
import { payrollApi, type PayslipResponse } from './api'
import { PayrollSummaryBar } from './components/payroll-summary-bar'
import { PAYSLIP_STATUS_BADGE } from './components/payslip-status-badge'
import { SearchableSelect } from '@/components/ui/searchable-select'
import { employeesApi, employeeLabel, isSyntheticEmployee } from '@/features/employees/api'
import { formatMoney } from '@/lib/format'
import { Link } from '@tanstack/react-router'

export function Payroll() {
  const queryClient = useQueryClient()
  const [page, setPage] = useState(1)
  const [perPage] = useState(20)
  const [periodFilter, setPeriodFilter] = useState('')
  const [generateOpen, setGenerateOpen] = useState(false)
  const [generateEmployeeId, setGenerateEmployeeId] = useState('')
  const [generatePeriod, setGeneratePeriod] = useState(() =>
    new Date().toISOString().slice(0, 7),
  )
  const {
    data: generateEmployees,
    isError: employeesError,
    refetch: refetchEmployees,
  } = useQuery({
    queryKey: ['employees', 'payroll-generate-picker'],
    queryFn: () => employeesApi.listAll(),
  })
  const realEmployees = (generateEmployees ?? []).filter(
    (e) => !isSyntheticEmployee(e),
  )
  const generateMut = useMutation({
    mutationFn: () => {
      const [year, month] = generatePeriod.split('-').map(Number)
      const periodStart = `${generatePeriod}-01`
      const periodEnd = new Date(Date.UTC(year, month, 0))
        .toISOString()
        .slice(0, 10)
      return payrollApi.generatePayslip({
        employeeId: generateEmployeeId,
        periodStart,
        periodEnd,
      })
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['payroll-payslips'] })
      toast.success('Payslip generated')
      setGenerateOpen(false)
    },
    onError: (e: any) =>
      toast.error(e.response?.data?.message || 'Could not generate payslip'),
  })

  const { data, isLoading, isError, error, refetch } = useQuery({
    queryKey: ['payroll-payslips', page, periodFilter],
    queryFn: () =>
      payrollApi
        .listPayslips({
          page,
          perPage,
          periodKey: periodFilter || undefined,
        })
        .then(r => r.data),
  })

  const payslips: PayslipResponse[] = Array.isArray(data?.data) ? data.data : []
  const meta = data?.meta

  const approveMut = useMutation({
    mutationFn: (id: string) => payrollApi.setPayslipStatus(id, { status: 'approved' }),
    onSuccess: () => { queryClient.invalidateQueries({ queryKey: ['payroll-payslips'] }); toast.success('Payslip approved') },
    onError: (e: any) => toast.error(e.response?.data?.message || 'Error'),
  })

  return (
    <>
      <Header fixed>
        <GlobalSearchBar className='me-auto' />
        <ThemeSwitch />
        <ProfileDropdown />
      </Header>
      <Main className='flex flex-1 flex-col gap-6'>
        <div className='flex items-end justify-between gap-2'>
          <div className='flex items-center gap-1.5'>
            <h2 className='text-2xl font-bold tracking-tight'>Payroll</h2>
            </div>
          <Button size='sm' onClick={() => setGenerateOpen(true)}>
            <Plus className='mr-1 h-4 w-4' /> Generate payslip
          </Button>
        </div>

        {isLoading ? (
          <div className='flex justify-center py-12'><EcoMateLoader size="lg" /></div>
        ) : isError && !data ? (
          // Error is never rendered as "no payslips" (gap-log P1): a payroll
          // outage must show a classified, retryable failure instead.
          <Card>
            <CardContent className='flex flex-col items-center justify-center py-12 text-center'>
              <AlertCircle className='mb-2 h-8 w-8 text-destructive' />
              <p className='mb-3 text-sm text-muted-foreground'>{classifyApiError(error).message}</p>
              <Button variant='outline' size='sm' onClick={() => refetch()}>
                <RefreshCw className='mr-1 h-3 w-3' /> Retry
              </Button>
            </CardContent>
          </Card>
        ) : (
          <>
            <PayrollSummaryBar summary={data?.meta?.summary} employeeCount={generateEmployees ? realEmployees.length : undefined} />
            <Card>
            <CardHeader>
              <div className='flex flex-wrap items-center justify-between gap-4'>
                <div>
                  <CardTitle>Payslips</CardTitle>
                                  </div>
                <div className='flex items-center gap-2'>
                  <Input
                    type='month'
                    value={periodFilter}
                    onChange={(e) => {
                      setPeriodFilter(e.target.value)
                      setPage(1)
                    }}
                    className='w-48'
                    aria-label='Filter by payroll period'
                  />
                  {periodFilter && (
                    <Button
                      variant='ghost'
                      size='icon'
                      className='h-9 w-9 shrink-0'
                      onClick={() => setPeriodFilter('')}
                      title='Clear period filter'
                    >
                      <X className='h-4 w-4' />
                    </Button>
                  )}
                </div>
              </div>
            </CardHeader>
            <CardContent>
              {payslips.length === 0 ? (
                <div className='space-y-3 py-12 text-center text-muted-foreground'>
                  <p>No payslips generated yet</p>
                  {generateEmployees && realEmployees.length === 0 ? (
                    <Button size='sm' asChild>
                      <Link to='/hr/employees'>Add employee</Link>
                    </Button>
                  ) : (
                    <Button size='sm' onClick={() => setGenerateOpen(true)}>
                      <Plus className='mr-1 h-4 w-4' /> Generate payslip
                    </Button>
                  )}
                </div>
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Employee</TableHead>
                      <TableHead>Period</TableHead>
                      <TableHead>Earnings</TableHead>
                      <TableHead>Deductions</TableHead>
                      <TableHead>Net Pay</TableHead>
                      <TableHead>Status</TableHead>
                      <TableHead className='w-24'>Actions</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {payslips.map(ps => (
                      <TableRow key={ps.id}>
                        <TableCell className='font-medium'>
  {ps.employee ? employeeLabel(ps.employee.employeeId, ps.employee.betterAuthUser?.name) : '—'}
</TableCell>
                        <TableCell className='text-sm text-muted-foreground'>
                          {formatDhakaDate(ps.periodStart)} - {formatDhakaDate(ps.periodEnd)}
                        </TableCell>
                        <TableCell className='tabular-nums'>{formatMoney(Number(ps.totalEarnings))}</TableCell>
                        <TableCell className={`tabular-nums ${Number(ps.totalDeductions) > 0 ? 'text-destructive' : 'text-muted-foreground'}`}>{formatMoney(Number(ps.totalDeductions))}</TableCell>
                        <TableCell className='font-semibold tabular-nums'>{formatMoney(Number(ps.netPay))}</TableCell>
                        <TableCell>
                          {(() => {
                            // Same labelled badge the detail views use — the
                            // row cell never shows the raw status code.
                            const badge = PAYSLIP_STATUS_BADGE[ps.status] ?? {
                              label: ps.status,
                              className: 'bg-muted text-muted-foreground',
                            }
                            return (
                              <Badge variant='secondary' className={badge.className}>
                                {badge.label}
                              </Badge>
                            )
                          })()}
                        </TableCell>
                        <TableCell>
                          <div className='flex gap-1'>
                            {ps.status === 'draft' && (
                              <Button variant='ghost' size='icon' className='h-7 w-7' disabled={approveMut.isPending} onClick={() => approveMut.mutate(ps.id)} title='Approve' aria-label='Approve payslip'>
                                <CheckCircle className='h-3.5 w-3.5 text-green-600' />
                              </Button>
                            )}
                          </div>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
              {meta && <DataTablePagination page={meta.page} totalPages={meta.totalPages} total={meta.total} onPageChange={setPage} />}
            </CardContent>
          </Card>
          </>
        )}
      </Main>

      <Dialog open={generateOpen} onOpenChange={setGenerateOpen}>
        <DialogContent className='rounded-[6px] sm:max-w-md'>
          <DialogHeader>
            <DialogTitle>Generate payslip</DialogTitle>
          </DialogHeader>
          <div className='space-y-3'>
            {employeesError && (
              <div className='flex items-center justify-between gap-2 rounded-[4px] border border-destructive/40 bg-destructive/5 px-2.5 py-1.5 text-xs'>
                <span>Could not load employees.</span>
                <Button variant='outline' size='sm' className='shrink-0' onClick={() => refetchEmployees()}>
                  <RefreshCw className='mr-1 h-3 w-3' /> Retry
                </Button>
              </div>
            )}
            <div className='space-y-1.5'>
              <Label>Employee *</Label>
              <SearchableSelect
                options={realEmployees.map((e) => ({
                  id: e.id,
                  label: employeeLabel(e.employeeId, e.betterAuthUser?.name),
                }))}
                value={generateEmployeeId || undefined}
                onChange={setGenerateEmployeeId}
                placeholder='Select employee'
                searchPlaceholder='Search employees…'
              />
            </div>
            <div className='space-y-1.5'>
              <Label htmlFor='payroll-generate-period'>Period *</Label>
              <Input
                id='payroll-generate-period'
                type='month'
                value={generatePeriod}
                onChange={(e) => setGeneratePeriod(e.target.value)}
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant='outline' onClick={() => setGenerateOpen(false)}>
              Cancel
            </Button>
            <Button
              disabled={
                !generateEmployeeId || !generatePeriod || generateMut.isPending
              }
              onClick={() => generateMut.mutate()}
            >
              {generateMut.isPending ? 'Generating…' : 'Generate'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
