import { useState } from 'react'
import type { PaginationState } from '@tanstack/react-table'
import {
  flexRender,
  useTable,
  type ColumnDef,
  type SortingState,
} from '@tanstack/react-table'
import { ChevronDown, ChevronUp, Package, ExternalLink } from 'lucide-react'
import { EcoMateLoader } from '@/assets/ecomate-loader'
import { format } from 'date-fns'
import { useNavigate } from '@tanstack/react-router'
import { cn } from '@/lib/utils'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { Input } from '@/components/ui/input'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import { DataTableColumnHeader, adminTableFeatures, type AdminTableFeatures} from '@/components/data-table'
import { CopyButton } from '@/components/copy-button'
import { DataTablePagination } from '@/components/data-table'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { ProfileDropdown } from '@/components/profile-dropdown'
import { ThemeSwitch } from '@/components/theme-switch'
import { useCustomersQuery, useCustomerOrderSummary } from './hooks'
import { type CustomerResponse } from './api'
import { PageInfo } from '@/components/page-info'
import { useDebouncedValue } from '@/lib/use-debounced-value'
import { QueryError } from '@/components/query-error'
import { toCsv, downloadCsv } from '@/lib/csv'
import { Download } from 'lucide-react'

function makeColumns(navigate: ReturnType<typeof useNavigate>): ColumnDef<AdminTableFeatures, CustomerResponse>[] {
  return [
    {
      id: 'fullName',
      header: ({ column }) => (
        <DataTableColumnHeader column={column} title='Name' />
      ),
      cell: ({ row }) => {
        const { firstName, lastName, phoneNumber, email, id } = row.original
        const name = `${firstName ?? ''} ${lastName ?? ''}`.trim()
        const fallback = phoneNumber || email || `Customer ${String(id).slice(0, 8)}`
        return (
          <span className='font-medium'>{name || fallback}</span>
        )
      },
    },
    {
      accessorKey: 'phoneNumber',
      header: ({ column }) => (
        <DataTableColumnHeader column={column} title='Phone' />
      ),
      cell: ({ row }) => {
        const phone = row.getValue('phoneNumber') as string
        return phone ? (
          <span className='text-nowrap inline-flex items-center gap-1'>
            {phone}
            <CopyButton text={phone} label='Phone' />
          </span>
        ) : <span className='text-muted-foreground'>—</span>
      },
      enableSorting: false,
    },
    {
      accessorKey: 'email',
      header: ({ column }) => (
        <DataTableColumnHeader column={column} title='Email' />
      ),
      cell: ({ row }) => (
        <span className='text-nowrap'>{(row.getValue('email') as string) || '—'}</span>
      ),
    },
    {
      accessorKey: 'createdAt',
      header: ({ column }) => (
        <DataTableColumnHeader column={column} title='Registered Date' />
      ),
      cell: ({ row }) => {
        const date = row.getValue('createdAt') as string
        return (
          <span className='text-nowrap'>
            {date ? format(new Date(date), 'MMM d, yyyy') : '-'}
          </span>
        )
      },
    },
    {
      id: 'totalOrders',
      header: ({ column }) => (
        <DataTableColumnHeader column={column} title='Orders' />
      ),
      cell: ({ row }) => {
        return (
          <div className='flex items-center gap-1'>
            <Button
              variant='outline'
              size='sm'
              className='h-8 px-2'
              onClick={(e) => {
                e.stopPropagation()
                navigate({ to: `/op/customers/${row.original.id}` })
              }}
            >
              <ExternalLink className='h-3.5 w-3.5' />
            </Button>
          </div>
        )
      },
      enableSorting: false,
    },
  ]
}

function CustomerDetail({ customer }: { customer: CustomerResponse }) {
  const { data: orderSummary, isLoading, isError, refetch } =
    useCustomerOrderSummary(customer.phoneNumber)

  if (isLoading) {
    return (
      <div className='flex items-center gap-2 px-4 py-8'>
        <EcoMateLoader size='sm' />
        <span className='text-sm text-muted-foreground'>
          Loading order summary...
        </span>
      </div>
    )
  }

  // Truth rule: a failed summary is an error with retry, never 0 orders / ৳0 spent.
  if (isError && !orderSummary) {
    return (
      <div className='flex items-center gap-3 px-4 py-8'>
        <span className='text-sm text-destructive'>Order summary unavailable.</span>
        <Button variant='outline' size='sm' onClick={() => refetch()}>
          Retry
        </Button>
      </div>
    )
  }

  return (
    <div className='grid gap-4 px-4 py-4 md:grid-cols-3'>
      <Card>
        <CardHeader className='flex flex-row items-center justify-between space-y-0 pb-2'>
          <CardTitle className='text-sm font-medium'>Total Orders</CardTitle>
          <Package className='h-4 w-4 text-muted-foreground' />
        </CardHeader>
        <CardContent>
          <div className='text-2xl font-bold'>
            {orderSummary?.summary?.totalOrders ?? '—'}
          </div>
        </CardContent>
      </Card>
      <Card>
        <CardHeader className='flex flex-row items-center justify-between space-y-0 pb-2'>
          <CardTitle className='text-sm font-medium'>Total Spent</CardTitle>
          <svg
            xmlns='http://www.w3.org/2000/svg'
            viewBox='0 0 24 24'
            fill='none'
            stroke='currentColor'
            strokeLinecap='round'
            strokeLinejoin='round'
            strokeWidth='2'
            className='h-4 w-4 text-muted-foreground'
          >
            <path d='M12 2v20M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6' />
          </svg>
        </CardHeader>
        <CardContent>
          <div className='text-2xl font-bold'>
            {orderSummary?.summary ? `৳${Number(orderSummary.summary.totalSpent ?? 0).toFixed(2)}` : '—'}
          </div>
        </CardContent>
      </Card>
      <Card>
        <CardHeader className='flex flex-row items-center justify-between space-y-0 pb-2'>
          <CardTitle className='text-sm font-medium'>Last Order</CardTitle>
          <svg
            xmlns='http://www.w3.org/2000/svg'
            viewBox='0 0 24 24'
            fill='none'
            stroke='currentColor'
            strokeLinecap='round'
            strokeLinejoin='round'
            strokeWidth='2'
            className='h-4 w-4 text-muted-foreground'
          >
            <rect width='18' height='18' x='3' y='4' rx='2' ry='2' />
            <line x1='16' x2='16' y1='2' y2='6' />
            <line x1='8' x2='8' y1='2' y2='6' />
            <line x1='3' x2='21' y1='10' y2='10' />
          </svg>
        </CardHeader>
        <CardContent>
          <div className='text-2xl font-bold'>
            {orderSummary?.summary?.lastOrderDate
              ? format(new Date(orderSummary.summary.lastOrderDate), 'MMM d, yyyy')
              : 'N/A'}
          </div>
        </CardContent>
      </Card>

      {orderSummary?.recentOrders && orderSummary.recentOrders.length > 0 && (
        <Card className='md:col-span-3'>
          <CardHeader>
            <CardTitle className='text-sm font-medium'>Recent Orders</CardTitle>
          </CardHeader>
          <CardContent>
            <div className='overflow-hidden rounded-[4px] border'>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Order ID</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead>Total</TableHead>
                    <TableHead>Date</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {orderSummary.recentOrders.map((order) => (
                      <TableRow key={order.id}>
                        <TableCell className='font-mono text-xs'>
                          <span className='inline-flex items-center gap-1'>
                            {order.displayId || order.id.slice(0, 8)}
                            <CopyButton text={order.displayId || order.id.slice(0, 8)} label='Order ID' />
                          </span>
                        </TableCell>
                      <TableCell>
                        <Badge
                          variant='outline'
                          className='capitalize'
                          style={{ borderColor: order.status.color, color: order.status.color }}
                        >
                          {order.status.name}
                        </Badge>
                      </TableCell>
                      <TableCell>৳{Number(order.total).toFixed(2)}</TableCell>
                      <TableCell className='text-nowrap'>
                        {format(new Date(order.createdAt), 'MMM d, yyyy')}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          </CardContent>
        </Card>
      )}
    </div>
  )
}

export function Customers() {
  const navigate = useNavigate()
  const [search, setSearch] = useState('')
  const debouncedSearch = useDebouncedValue(search)
  const [pagination, setPagination] = useState<PaginationState>({
    pageIndex: 0,
    pageSize: 10,
  })
  const [sorting, setSorting] = useState<SortingState>([])
  const [expandedRowId, setExpandedRowId] = useState<string | null>(null)

  const { data, isLoading, isError, refetch } = useCustomersQuery({
    page: pagination.pageIndex + 1,
    perPage: pagination.pageSize,
    search: debouncedSearch || undefined,
  })

  const columns = makeColumns(navigate)

  const table = useTable({
    features: adminTableFeatures,
    data: data?.data || [],
    columns,
    pageCount: data?.meta?.totalPages || 0,
    state: {
      pagination,
      sorting,
    },
    manualPagination: true,
    onPaginationChange: (updater) => {
      if (typeof updater === 'function') {
        const newState = updater(pagination)
        setPagination(newState)
      } else {
        setPagination(updater)
      }
    },
    onSortingChange: setSorting,
  })

  return (
    <>
      <Header fixed>
        <div className='me-auto flex flex-1 items-center gap-2'>
          <Input
            placeholder='Search by name, email, or phone...'
            value={search}
            onChange={(e) => {
              setSearch(e.target.value)
              setPagination((prev) => ({ ...prev, pageIndex: 0 }))
            }}
            className='h-8 w-full sm:w-80'
          />
        </div>
        <ThemeSwitch />
        <ProfileDropdown />
      </Header>

      <Main className='flex flex-1 flex-col gap-4 sm:gap-6'>
        {isError && <QueryError message='Failed to load customers.' onRetry={() => refetch()} />}
        <div className='flex items-center justify-between gap-1.5'>
          <h2 className='text-2xl font-bold tracking-tight'>Customers</h2>
          <Button
            variant='outline'
            size='sm'
            disabled={!data?.data?.length}
            onClick={() =>
              downloadCsv(
                'customers.csv',
                toCsv(
                  ['Name', 'Phone', 'Email'],
                  (data?.data || []).map((c: any) => [
                    `${c.firstName ?? ''} ${c.lastName ?? ''}`.trim(),
                    c.phoneNumber,
                    c.email,
                  ]),
                ),
              )
            }
          >
            <Download className='me-1 h-4 w-4' /> Export
          </Button>
          </div>

        <div className='flex flex-1 flex-col gap-4'>
          <div className='overflow-hidden rounded-[4px] border'>
            <Table>
              <TableHeader>
                {table.getHeaderGroups().map((headerGroup) => (
                  <TableRow key={headerGroup.id}>
                    {headerGroup.headers.map((header) => (
                      <TableHead key={header.id} colSpan={header.colSpan}>
                        {header.isPlaceholder
                          ? null
                          : flexRender(
                              header.column.columnDef.header,
                              header.getContext()
                            )}
                      </TableHead>
                    ))}
                  </TableRow>
                ))}
              </TableHeader>
              <TableBody>
                {isLoading ? (
                  <TableRow>
                    <TableCell
                      colSpan={columns.length}
                      className='h-24 text-center'
                    >
                      Loading...
                    </TableCell>
                  </TableRow>
                ) : table.getRowModel().rows?.length ? (
                  table.getRowModel().rows.map((row) => [
                    <TableRow
                      key={row.id}
                      className={cn(
                        'cursor-pointer transition-colors hover:bg-muted/50',
                        expandedRowId === row.original.id && 'bg-muted/30'
                      )}
                      onClick={() =>
                        setExpandedRowId(
                          expandedRowId === row.original.id
                            ? null
                            : row.original.id
                        )
                      }
                    >
                      {row.getVisibleCells().map((cell) => (
                        <TableCell key={cell.id}>
                          <div className='flex items-center gap-2'>
                            {cell.column.id === 'totalOrders' && (
                              expandedRowId === row.original.id ? (
                                <ChevronUp className='h-4 w-4 text-muted-foreground' />
                              ) : (
                                <ChevronDown className='h-4 w-4 text-muted-foreground' />
                              )
                            )}
                            {flexRender(
                              cell.column.columnDef.cell,
                              cell.getContext()
                            )}
                          </div>
                        </TableCell>
                      ))}
                    </TableRow>,
                    expandedRowId === row.original.id && (
                      <TableRow key={`${row.id}-detail`}>
                        <TableCell colSpan={columns.length} className='p-0'>
                          <CustomerDetail customer={row.original} />
                        </TableCell>
                      </TableRow>
                    ),
                  ])
                ) : (
                  <TableRow>
                    <TableCell
                      colSpan={columns.length}
                      className='h-16 text-center'
                    >
                      <p className='text-sm text-muted-foreground'>{search ? 'No customers match your search.' : 'No customers yet — they appear here after their first order.'}</p>
                      {!search && (
                        <Button variant='outline' size='sm' className='mt-2 h-8 text-xs' onClick={() => navigate({ to: '/op/orders/create' as any })}>
                          Create an order
                        </Button>
                      )}
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          </div>
          <DataTablePagination table={table} className='mt-auto' />
        </div>
      </Main>
    </>
  )
}
