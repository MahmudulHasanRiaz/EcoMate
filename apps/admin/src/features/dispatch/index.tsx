import { useState, useEffect, useRef } from 'react'
import type { PaginationState } from '@tanstack/react-table'
import { Plus } from 'lucide-react'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { ProfileDropdown } from '@/components/profile-dropdown'
import { ThemeSwitch } from '@/components/theme-switch'
import { Button } from '@/components/ui/button'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { PageInfo } from '@/components/page-info'
import { QueryError } from '@/components/query-error'
import { useDispatchList, useDispatchMutations, useDispatchSync } from './hooks'
import { DispatchMetrics } from './dispatch-metrics'
import { DispatchTable } from './dispatch-table'
import { CreateDispatchDialog } from './create-dispatch-dialog'
import { AssignDispatchDialog } from './assign-dispatch-dialog'
import type { DispatchResponse } from './api'

export function DispatchPage() {
  const [pagination, setPagination] = useState<PaginationState>({
    pageIndex: 0,
    pageSize: 10,
  })
  const [search, setSearch] = useState('')
  const [debouncedSearch, setDebouncedSearch] = useState('')
  const debounceRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => {
    clearTimeout(debounceRef.current)
    debounceRef.current = setTimeout(() => setDebouncedSearch(search), 300)
    return () => clearTimeout(debounceRef.current)
  }, [search])
  const [statusFilter, setStatusFilter] = useState('')
  const [courierFilter, setCourierFilter] = useState('')
  const [unmatchedOnly, setUnmatchedOnly] = useState(false)

  // Filters are server-side (manual pagination) — any filter/search change
  // must reset to page 1, otherwise results disappear on a filtered page
  // whose page number no longer exists.
  useEffect(() => {
    setPagination((p) => ({ ...p, pageIndex: 0 }))
  }, [statusFilter, courierFilter, debouncedSearch, unmatchedOnly])

  const [createOpen, setCreateOpen] = useState(false)
  const [deleteId, setDeleteId] = useState<string | null>(null)
  const [assignTarget, setAssignTarget] = useState<DispatchResponse | null>(
    null,
  )

  const { data, isLoading, isError, refetch } = useDispatchList({
    page: pagination.pageIndex + 1,
    perPage: pagination.pageSize,
    search: debouncedSearch || undefined,
    status: statusFilter || undefined,
    courier: courierFilter || undefined,
    unmatched: unmatchedOnly ? 'true' : undefined,
  })

  const { remove, confirmPanelCancel } = useDispatchMutations()
  const syncMutation = useDispatchSync()

  const activeFilterCount =
    (statusFilter ? 1 : 0) + (courierFilter ? 1 : 0) + (unmatchedOnly ? 1 : 0)

  // The overview strip follows the exact same filters as the list.
  const filterParams = {
    search: debouncedSearch || undefined,
    status: statusFilter || undefined,
    courier: courierFilter || undefined,
    unmatched: unmatchedOnly ? 'true' : undefined,
  }

  const resetFilters = () => {
    setStatusFilter('')
    setCourierFilter('')
    setUnmatchedOnly(false)
  }

  return (
    <>
      <Header fixed>
        <div className='me-auto' />
        <ThemeSwitch />
        <ProfileDropdown />
      </Header>

      <Main className='flex flex-1 flex-col gap-3 sm:gap-4'>
        <div className='flex items-center justify-between gap-2'>
          <h2 className='flex min-w-0 items-center gap-2 text-xl font-bold tracking-tight sm:text-2xl'>
            Dispatch
            <PageInfo text='Courier dispatches for orders — create, assign, track and sync with the courier panel.' />
          </h2>
          <Button size='sm' className='shrink-0 gap-1' disabled={isError && !data}
            title={isError && !data ? 'Unavailable — dispatches could not be loaded. Retry first.' : undefined}
            onClick={() => setCreateOpen(true)}>
            <Plus size={16} /> <span>Create dispatch</span>
          </Button>
        </div>

        {isError && !data && (
          <QueryError message='Could not load dispatches. Please try again.' onRetry={() => refetch()} />
        )}
        <DispatchMetrics
          params={filterParams}
          filtered={activeFilterCount > 0 || !!debouncedSearch}
          suppressError={isError && !data}
        />

        <DispatchTable
          data={data?.data || []}
          total={data?.total || 0}
          pagination={pagination}
          onPaginationChange={setPagination}
          search={search}
          onSearchChange={setSearch}
          statusFilter={statusFilter}
          onStatusFilterChange={setStatusFilter}
          courierFilter={courierFilter}
          onCourierFilterChange={setCourierFilter}
          statusCounts={data?.facets?.status}
          courierCounts={data?.facets?.courier}
          activeFilterCount={activeFilterCount}
          onResetFilters={resetFilters}
          isLoading={isLoading}
          isSyncing={syncMutation.isPending}
          onDelete={(id) => setDeleteId(id)}
          onSyncSelected={(entries) => syncMutation.mutate(entries)}
          syncProgress={syncMutation.progress}
          onCancelSync={syncMutation.cancel}
          onConfirmPanelCancel={(id) => confirmPanelCancel.mutate(id)}
          confirmingId={
            confirmPanelCancel.isPending
              ? (confirmPanelCancel.variables as string | undefined) ?? null
              : null
          }
          onAssign={(dispatch) => setAssignTarget(dispatch)}
          unmatchedOnly={unmatchedOnly}
          onUnmatchedOnlyChange={setUnmatchedOnly}
        />
      </Main>

      <CreateDispatchDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
      />

      <AssignDispatchDialog
        dispatch={assignTarget}
        onOpenChange={(open) => {
          if (!open) setAssignTarget(null)
        }}
      />

      <ConfirmDialog
        key='dispatch-delete'
        destructive
        open={!!deleteId}
        onOpenChange={() => setDeleteId(null)}
        handleConfirm={() => {
          if (deleteId) {
            remove.mutate(deleteId)
            setDeleteId(null)
          }
        }}
        className='max-w-md'
        title='Delete this dispatch?'
        desc='This action cannot be undone.'
        confirmText='Delete'
      />
    </>
  )
}
