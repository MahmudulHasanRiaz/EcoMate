import { useState } from 'react'
import type { PaginationState } from '@tanstack/react-table'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { ProfileDropdown } from '@/components/profile-dropdown'
import { GlobalSearchBar } from '@/components/global-search-bar'
import { ThemeSwitch } from '@/components/theme-switch'
import { useUsersQuery } from './hooks'
import { UsersDialogs } from './components/users-dialogs'
import { UsersPrimaryButtons } from './components/users-primary-buttons'
import { UsersProvider } from './components/users-provider'
import { UsersTable } from './components/users-table'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { USER_ROLES } from './constants'
import { PageInfo } from '@/components/page-info'
import { Input } from '@/components/ui/input'
import { Search } from 'lucide-react'

export function Users() {
  const [pagination, setPagination] = useState<PaginationState>({
    pageIndex: 0,
    pageSize: 10,
  })
  const [roleFilter, setRoleFilter] = useState<string>('all_except_customer')
  const [search, setSearch] = useState('')

  const { data, isLoading, isError, refetch } = useUsersQuery({
    page: pagination.pageIndex + 1,
    perPage: pagination.pageSize,
    role: roleFilter,
    search: search.trim() || undefined,
  })

  const handleRoleChange = (val: string) => {
    setRoleFilter(val)
    setPagination(prev => ({ ...prev, pageIndex: 0 }))
  }

  return (
    <UsersProvider>
      <Header fixed>
        <GlobalSearchBar className='me-auto' />
        <ThemeSwitch />
        <ProfileDropdown />
      </Header>

      <Main className='flex flex-1 flex-col gap-4 sm:gap-6'>
        <div className='flex flex-wrap items-end justify-between gap-2'>
          <div className='flex items-center gap-1.5'>
            <h2 className='text-2xl font-bold tracking-tight'>User List</h2>
            </div>
          <UsersPrimaryButtons />
        </div>

        <div className='flex flex-wrap items-center gap-2'>
          <div className='relative'>
            <Search
              aria-hidden
              className='pointer-events-none absolute inset-s-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground'
            />
            <Input
              type='search'
              value={search}
              onChange={(e) => {
                setSearch(e.target.value)
                setPagination((prev) => ({ ...prev, pageIndex: 0 }))
              }}
              placeholder='Search name, email, phone…'
              aria-label='Search users'
              className='h-9 w-56 rounded-[4px] ps-8 text-[13px]'
            />
          </div>
          <Select value={roleFilter} onValueChange={handleRoleChange}>
            <SelectTrigger className='w-[240px]'>
              <SelectValue placeholder='Select Role' />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value='all_except_customer'>All (Customer Excluded)</SelectItem>
              <SelectItem value='all'>All Users</SelectItem>
              {USER_ROLES.map((r) => (
                <SelectItem key={r.value} value={r.value}>{r.label}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        {isError && !data ? (
          <div className='flex flex-wrap items-center gap-3 rounded-[4px] border border-destructive/30 bg-destructive/5 p-4'>
            <p className='text-sm'>Could not load users.</p>
            <button
              type='button'
              className='text-sm font-medium text-primary hover:underline'
              onClick={() => void refetch()}
            >
              Retry
            </button>
          </div>
        ) : (
        <UsersTable
          data={data?.data || []}
          pageCount={data?.meta?.totalPages || 0}
          pagination={pagination}
          onPaginationChange={setPagination}
          isLoading={isLoading}
        />
        )}
      </Main>

      <UsersDialogs />
    </UsersProvider>
  )
}
