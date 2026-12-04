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
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { Label } from '@/components/ui/label'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Table, TableHeader, TableRow, TableHead, TableBody, TableCell } from '@/components/ui/table'
import { DataTablePagination } from '@/components/data-table-pagination'
import { formatDhakaDate } from '@/lib/dhaka-time'
import { classifyApiError } from '@/lib/api-error'
import { payrollApi, type PayslipResponse } from './api'
import { PayrollSummaryBar } from './components/payroll-summary-bar'
import { PAYSLIP_STATUS_BADGE } from './components/payslip-status-badge'
import { PageInfo } from '@/components/page-info'

export function Payroll() {
  const queryClient = useQueryClient()
  const [page, setPage] = useState(1)
  const [perPage] = useState(20)
  const [periodFilter, setPeriodFilter] = useState('')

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
            <PayrollSummaryBar summary={data?.meta?.summary} />
            <Card>
            <CardHeader>
              <div className='flex flex-wrap items-center justify-between gap-4'>
                <div>
                  <CardTitle>Payslips</CardTitle>
                  <CardDescription>All generated payslips across employees.</CardDescription>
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
                <div className='text-center py-12 text-muted-foreground'>No payslips generated yet</div>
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
  {ps.employee ? `${ps.employee.employeeId} · ${ps.employee.betterAuthUser?.name || '—'}` : '—'}
</TableCell>
                        <TableCell className='text-sm text-muted-foreground'>
                          {formatDhakaDate(ps.periodStart)} - {formatDhakaDate(ps.periodEnd)}
                        </TableCell>
                        <TableCell>{Number(ps.totalEarnings).toLocaleString()} ৳</TableCell>
                        <TableCell className='text-destructive'>{Number(ps.totalDeductions).toLocaleString()} ৳</TableCell>
                        <TableCell className='font-semibold'>{Number(ps.netPay).toLocaleString()} ৳</TableCell>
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
    </>
  )
}
