import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { usersApi, type UsersQuery } from './api'

export function useUsersQuery(query: UsersQuery) {
  const { data, isLoading, isError, error, refetch } = useQuery({
    queryKey: ['users', query],
    queryFn: () => usersApi.list(query).then((r) => r.data),
  })
  return { data, isLoading, isError, error, refetch }
}

export function useUserMutations() {
  const queryClient = useQueryClient()

  const createUser = useMutation({
    mutationFn: usersApi.create,
    onSuccess: () => {
      toast.success('User created successfully')
      queryClient.invalidateQueries({ queryKey: ['users'] })
    },
    onError: (error: any) => {
      toast.error(error.response?.data?.message || 'Failed to create user')
    },
  })

  const updateUser = useMutation({
    mutationFn: ({ id, data }: { id: string; data: any }) =>
      usersApi.update(id, data),
    onSuccess: () => {
      toast.success('User updated successfully')
      queryClient.invalidateQueries({ queryKey: ['users'] })
    },
    onError: (error: any) => {
      toast.error(error.response?.data?.message || 'Failed to update user')
    },
  })

  const deleteUser = useMutation({
    mutationFn: (id: string) => usersApi.delete(id),
    onSuccess: () => {
      toast.success('User deleted successfully')
      queryClient.invalidateQueries({ queryKey: ['users'] })
    },
    onError: (error: any) => {
      toast.error(error.response?.data?.message || 'Failed to delete user')
    },
  })

  const bulkDeleteUsers = useMutation({
    mutationFn: (ids: string[]) => usersApi.bulkDelete(ids),
    onSuccess: (_data, ids) => {
      toast.success(`${ids.length} users deleted successfully`)
      queryClient.invalidateQueries({ queryKey: ['users'] })
    },
    onError: (error: any) => {
      toast.error(error.response?.data?.message || 'Failed to delete users')
    },
  })

  const bulkUpdateUsers = useMutation({
    mutationFn: ({
      ids,
      status,
      roles,
    }: {
      ids: string[]
      status: string
      roles?: Record<string, string>
    }) => usersApi.bulkUpdate(ids, status, roles),
    onSuccess: () => {
      toast.success('Users updated successfully')
      queryClient.invalidateQueries({ queryKey: ['users'] })
    },
    onError: (error: any) => {
      toast.error(error.response?.data?.message || 'Failed to update users')
    },
  })

  const deactivateUser = useMutation({
    mutationFn: (id: string) => usersApi.deactivate(id),
    onSuccess: () => {
      toast.success('User deactivated')
      queryClient.invalidateQueries({ queryKey: ['users'] })
    },
    onError: (error: any) => {
      toast.error(error.response?.data?.message || 'Failed to deactivate user')
    },
  })

  const reactivateUser = useMutation({
    mutationFn: ({ id, role }: { id: string; role?: string }) =>
      usersApi.reactivate(id, role),
    onSuccess: () => {
      toast.success('User reactivated')
      queryClient.invalidateQueries({ queryKey: ['users'] })
    },
    onError: (error: any) => {
      toast.error(error.response?.data?.message || 'Failed to reactivate user')
    },
  })

  const resetUserMfa = useMutation({
    mutationFn: usersApi.resetMfa,
    onSuccess: () => {
      toast.success('Two-factor authentication reset')
      queryClient.invalidateQueries({ queryKey: ['users'] })
    },
    onError: (error: any) => {
      toast.error(
        error.response?.data?.message ||
          'Failed to reset two-factor authentication',
      )
    },
  })

  return {
    resetUserMfa,
    createUser,
    updateUser,
    deleteUser,
    bulkDeleteUsers,
    bulkUpdateUsers,
    deactivateUser,
    reactivateUser,
  }
}
