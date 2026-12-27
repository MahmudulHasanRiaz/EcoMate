import { useState, useEffect } from 'react'
import { useNavigate } from '@tanstack/react-router'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { Plus, Pencil, Trash2, ChevronLeft, ChevronRight, Eye, RotateCcw, ArrowDownAZ, ArrowUpAZ, Search } from 'lucide-react'
import { EcoMateLoader } from '@/assets/ecomate-loader'
import { employeesApi, type EmployeeResponse, type EmploymentType, type EmployeeStatus, type AttendanceMethod, type EmployeesQuery, ATTENDANCE_METHOD_LABELS } from './api'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { ProfileDropdown } from '@/components/profile-dropdown'
import { GlobalSearchBar } from '@/components/global-search-bar'
import { ThemeSwitch } from '@/components/theme-switch'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Card, CardContent } from '@/components/ui/card'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { Label } from '@/components/ui/label'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Table, TableHeader, TableRow, TableHead, TableBody, TableCell } from '@/components/ui/table'
import { useDepartmentsQuery } from '@/features/departments/hooks'
import { useDesignationsQuery } from '@/features/designations/hooks'
import { EditEmployeeDialog } from './components/edit-employee-dialog'
import { formatMoney } from '@/lib/format'

const STATUS_BADGE: Record<EmployeeStatus, string> = {
  active: 'bg-green-100 text-green-800 dark:bg-green-900/30 dark:text-green-300',
  inactive: 'bg-gray-100 text-gray-800 dark:bg-gray-800 dark:text-gray-300',
  terminated: 'bg-red-100 text-red-800 dark:bg-red-900/30 dark:text-red-300',
  resigned: 'bg-amber-100 text-amber-800 dark:bg-amber-900/30 dark:text-amber-300',
  on_leave: 'bg-yellow-100 text-yellow-800 dark:bg-yellow-900/30 dark:text-yellow-300',
  suspended: 'bg-rose-100 text-rose-800 dark:bg-rose-900/30 dark:text-rose-300',
}

const EMPLOYMENT_TYPE_BADGE: Record<EmploymentType, string> = {
  full_time: 'bg-blue-100 text-blue-800 dark:bg-blue-900/30 dark:text-blue-300',
  part_time: 'bg-purple-100 text-purple-800 dark:bg-purple-900/30 dark:text-purple-300',
  contract: 'bg-orange-100 text-orange-800 dark:bg-orange-900/30 dark:text-orange-300',
  internship: 'bg-teal-100 text-teal-800 dark:bg-teal-900/30 dark:text-teal-300',
}

const EMPLOYMENT_TYPE_LABELS: Record<EmploymentType, string> = {
  full_time: 'Full Time',
  part_time: 'Part Time',
  contract: 'Contract',
  internship: 'Internship',
}

const STATUS_LABELS: Record<EmployeeStatus, string> = {
  active: 'Active',
  inactive: 'Inactive',
  terminated: 'Terminated',
  resigned: 'Resigned',
  on_leave: 'On Leave',
  suspended: 'Suspended',
}

export { STATUS_BADGE, STATUS_LABELS, EMPLOYMENT_TYPE_BADGE, EMPLOYMENT_TYPE_LABELS }

function formatCurrency(amount: number | null | undefined) {
  if (amount == null) return '—'
  return formatMoney(amount, 2)
}

export function Employees() {
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const [page, setPage] = useState(1)
  const [perPage, setPerPage] = useState(10)
  const [statusFilter, setStatusFilter] = useState('')
  const [departmentFilter, setDepartmentFilter] = useState('')
  const [designationFilter, setDesignationFilter] = useState('')
  const [attendanceFilter, setAttendanceFilter] = useState('')
  const [sortBy, setSortBy] = useState<'createdAt' | 'joiningDate' | 'employeeId' | 'name'>('createdAt')
  const [sortOrder, setSortOrder] = useState<'asc' | 'desc'>('desc')
  const [searchInput, setSearchInput] = useState('')
  const [search, setSearch] = useState('')
  const [editOpen, setEditOpen] = useState(false)
  const [editing, setEditing] = useState<EmployeeResponse | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<EmployeeResponse | null>(null)

  const { data: departments } = useDepartmentsQuery()
  const { data: designations } = useDesignationsQuery()

  useEffect(() => {
    const t = setTimeout(() => { setSearch(searchInput); setPage(1) }, 300)
    return () => clearTimeout(t)
  }, [searchInput])

  const query: EmployeesQuery = {
    page,
    perPage,
    status: statusFilter || undefined,
    departmentId: departmentFilter || undefined,
    designationId: designationFilter || undefined,
    attendanceMethod: (attendanceFilter || undefined) as AttendanceMethod | undefined,
    search: search || undefined,
    sortBy,
    sortOrder,
  }

  const { data, isLoading, isError, error, refetch } = useQuery({
    queryKey: ['employees', query],
    queryFn: () => employeesApi.list(query).then(r => r.data),
  })

  const deleteMut = useMutation({
    mutationFn: (id: string) => employeesApi.delete(id),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['employees'] })
      setDeleteTarget(null)
      toast.success('Employee deleted')
    },
    onError: (e: any) => toast.error(e.response?.data?.message || 'Error deleting employee'),
  })

  function openEdit(employee: EmployeeResponse) {
    setEditing(employee)
    setEditOpen(true)
  }

  // Shadow/synthetic employees are internal test rows — out of the live list.
  const listData = (data?.data || []).filter(
    (e) =>
      !/shadow|synthetic|synth/i.test(
        `${e.employeeId} ${e.betterAuthUser?.name ?? ''} ${e.betterAuthUser?.email ?? ''}`,
      ),
  )
  const totalPages = data?.meta?.totalPages || 1

  return (
    <>
      <Header fixed>
        <GlobalSearchBar className='me-auto' />
        <ThemeSwitch />
        <ProfileDropdown />
      </Header>

      <Main className='flex flex-1 flex-col gap-4 sm:gap-6'>
        <div className='flex flex-wrap items-end justify-between gap-2'>
          <div className='flex items-center gap-1.5'>
            <h2 className='text-2xl font-bold tracking-tight'>Employees</h2>
            </div>
          <Button size='sm' onClick={() => navigate({ to: '/op/employees/create' })}>
            <Plus className='h-4 w-4 mr-1' /> Add Employee
          </Button>
        </div>

        <div className='flex flex-col gap-3'>
          <div className='relative max-w-md'>
            <Search className='absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground' />
            <Input
              className='pl-9'
              placeholder='Search name, email or employee ID...'
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
            />
          </div>
          <div className='flex flex-wrap gap-2'>
            <Select value={statusFilter || 'all'} onValueChange={(v) => { setStatusFilter(v === 'all' ? '' : v); setPage(1) }}>
              <SelectTrigger className='w-[140px] h-9'><SelectValue placeholder='Status' /></SelectTrigger>
              <SelectContent>
                <SelectItem value='all'>All Status</SelectItem>
                {Object.entries(STATUS_LABELS).map(([value, label]) => (
                  <SelectItem key={value} value={value}>{label}</SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select value={departmentFilter || 'all'} onValueChange={(v) => { setDepartmentFilter(v === 'all' ? '' : v); setPage(1) }}>
              <SelectTrigger className='w-[160px] h-9'><SelectValue placeholder='Department' /></SelectTrigger>
              <SelectContent>
                <SelectItem value='all'>All Departments</SelectItem>
                {(departments?.data || []).map((d: any) => (
                  <SelectItem key={d.id} value={d.id}>{d.name}</SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select value={designationFilter || 'all'} onValueChange={(v) => { setDesignationFilter(v === 'all' ? '' : v); setPage(1) }}>
              <SelectTrigger className='w-[160px] h-9'><SelectValue placeholder='Designation' /></SelectTrigger>
              <SelectContent>
                <SelectItem value='all'>All Designations</SelectItem>
                {(designations || []).map((d: any) => (
                  <SelectItem key={d.id} value={d.id}>{d.name}</SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select value={attendanceFilter || 'all'} onValueChange={(v) => { setAttendanceFilter(v === 'all' ? '' : v); setPage(1) }}>
              <SelectTrigger className='w-[150px] h-9'><SelectValue placeholder='Attendance' /></SelectTrigger>
              <SelectContent>
                <SelectItem value='all'>All Methods</SelectItem>
                <SelectItem value='APP'>{ATTENDANCE_METHOD_LABELS.APP}</SelectItem>
                <SelectItem value='MACHINE'>{ATTENDANCE_METHOD_LABELS.MACHINE}</SelectItem>
                <SelectItem value='NONE'>{ATTENDANCE_METHOD_LABELS.NONE}</SelectItem>
              </SelectContent>
            </Select>
            <Select value={sortBy} onValueChange={(v) => setSortBy(v as typeof sortBy)}>
              <SelectTrigger className='w-[150px] h-9'><SelectValue placeholder='Sort by' /></SelectTrigger>
              <SelectContent>
                <SelectItem value='createdAt'>Created At</SelectItem>
                <SelectItem value='joiningDate'>Joining Date</SelectItem>
                <SelectItem value='employeeId'>Employee ID</SelectItem>
                <SelectItem value='name'>Name</SelectItem>
              </SelectContent>
            </Select>
            <Button variant='outline' size='sm' className='h-9' onClick={() => { setSortOrder(s => s === 'asc' ? 'desc' : 'asc'); setPage(1) }} title='Toggle sort order'>
              {sortOrder === 'asc' ? <ArrowUpAZ className='h-4 w-4' /> : <ArrowDownAZ className='h-4 w-4' />}
            </Button>
            <Select value={String(perPage)} onValueChange={(v) => { setPerPage(Number(v)); setPage(1) }}>
              <SelectTrigger className='w-[110px] h-9'><SelectValue placeholder='Per page' /></SelectTrigger>
              <SelectContent>
                <SelectItem value='10'>10 / page</SelectItem>
                <SelectItem value='25'>25 / page</SelectItem>
                <SelectItem value='50'>50 / page</SelectItem>
              </SelectContent>
            </Select>
          </div>
        </div>

        <Card>
          <CardContent className='p-0'>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Employee ID</TableHead>
                  <TableHead>Name</TableHead>
                  <TableHead>Email</TableHead>
                  <TableHead>Designation</TableHead>
                  <TableHead>Access Preset</TableHead>
                  <TableHead>Type</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead className='text-right'>Salary</TableHead>
                  <TableHead className='w-[80px]'></TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {isLoading ? (
                  <TableRow>
                    <TableCell colSpan={9} className='text-center py-8'>
                      <EcoMateLoader size='md' className='mx-auto' />
                    </TableCell>
                  </TableRow>
                ) : isError ? (
                  <TableRow>
                    <TableCell colSpan={9} className='py-8'>
                      <div className='flex flex-col items-center gap-3 text-center'>
                        <p className='text-sm text-muted-foreground'>
                          {(error as any)?.response?.status === 403
                            ? 'You don\'t have permission to view employees.'
                            : 'Could not load employees.'}
                        </p>
                        <Button variant='outline' size='sm' onClick={() => refetch()}>
                          <RotateCcw className='h-4 w-4 mr-1' /> Retry
                        </Button>
                      </div>
                    </TableCell>
                  </TableRow>
                ) : listData.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={9} className='text-center py-8 text-muted-foreground'>
                      No employees found
                    </TableCell>
                  </TableRow>
                ) : (
                  listData.map(employee => (
                    <TableRow key={employee.id}>
                      <TableCell>
                        <button
                          type='button'
                          onClick={() => navigate({ to: '/hr/employees/$id', params: { id: employee.id } })}
                          className='font-mono text-xs font-semibold text-primary hover:underline'
                        >
                          {employee.employeeId}
                        </button>
                      </TableCell>
                      <TableCell>
                        <button
                          type='button'
                          onClick={() => navigate({ to: '/hr/employees/$id', params: { id: employee.id } })}
                          className='font-medium text-foreground hover:text-primary hover:underline text-left'
                        >
                          {employee.betterAuthUser?.name || '—'}
                        </button>
                      </TableCell>
                      <TableCell className='text-muted-foreground'>{employee.betterAuthUser?.email || '—'}</TableCell>
                      <TableCell>{employee.designation?.name || '—'}</TableCell>
                      <TableCell>{employee.accessPreset?.name || '—'}</TableCell>
                      <TableCell>
                        <Badge variant='secondary' className={EMPLOYMENT_TYPE_BADGE[employee.employmentType]}>
                          {EMPLOYMENT_TYPE_LABELS[employee.employmentType]}
                        </Badge>
                      </TableCell>
                      <TableCell>
                        <Badge variant='secondary' className={STATUS_BADGE[employee.status]}>
                          {STATUS_LABELS[employee.status]}
                        </Badge>
                      </TableCell>
                      <TableCell className='text-right font-mono'>{formatCurrency(employee.salary)}</TableCell>
                      <TableCell>
                        <div className='flex gap-1'>
                          <Button
                            variant='ghost' size='icon' className='h-7 w-7'
                            onClick={() => navigate({ to: '/hr/employees/$id', params: { id: employee.id } })}
                            title='View'
                          >
                            <Eye className='h-3.5 w-3.5' />
                          </Button>
                          <Button variant='ghost' size='icon' className='h-7 w-7' aria-label='Edit employee' title='Edit' onClick={() => openEdit(employee)}>
                            <Pencil className='h-3.5 w-3.5' />
                          </Button>
                          {/* The owner can never be deleted — no icon. */}
                          {employee.betterAuthUser?.role !== 'superadmin' && (
                            <Button variant='ghost' size='icon' className='h-7 w-7' aria-label='Delete employee' title='Delete' onClick={() => setDeleteTarget(employee)}>
                              <Trash2 className='h-3.5 w-3.5 text-destructive' />
                            </Button>
                          )}
                        </div>
                      </TableCell>
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
          </CardContent>
          {totalPages > 1 && (
            <div className='flex items-center justify-between px-4 py-3 border-t'>
              <span className='text-sm text-muted-foreground'>
                Page {page} of {totalPages}
              </span>
              <div className='flex items-center gap-1'>
                <Button
                  variant='outline' size='icon' className='h-8 w-8'
                  disabled={page <= 1}
                  onClick={() => setPage(p => Math.max(1, p - 1))}
                 aria-label='Previous page'><ChevronLeft className='h-4 w-4' /></Button>
                {Array.from({ length: totalPages }, (_, i) => i + 1).map(p => (
                  <Button
                    key={p}
                    variant={p === page ? 'default' : 'outline'}
                    size='icon' className='h-8 w-8'
                    onClick={() => setPage(p)}
                  >{p}</Button>
                ))}
                <Button
                  variant='outline' size='icon' className='h-8 w-8'
                  disabled={page >= totalPages}
                  onClick={() => setPage(p => Math.min(totalPages, p + 1))}
                 aria-label='Next page'><ChevronRight className='h-4 w-4' /></Button>
              </div>
            </div>
          )}
        </Card>
      </Main>

      <EditEmployeeDialog
        open={editOpen}
        onOpenChange={(o) => {
          setEditOpen(o)
          if (!o) setEditing(null)
        }}
        employee={editing}
      />

      <Dialog open={!!deleteTarget} onOpenChange={o => { if (!o) setDeleteTarget(null) }}>
        <DialogContent className='sm:max-w-[400px]'>
          <DialogHeader>
            <DialogTitle>Delete Employee</DialogTitle>
          </DialogHeader>
          <p className='text-sm text-muted-foreground'>
            Are you sure you want to delete {deleteTarget?.betterAuthUser?.name}? This action cannot be undone.
          </p>
          <DialogFooter>
            <Button variant='outline' onClick={() => setDeleteTarget(null)}>Cancel</Button>
            <Button variant='destructive' onClick={() => deleteTarget && deleteMut.mutate(deleteTarget.id)} disabled={deleteMut.isPending}>
              Delete
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
