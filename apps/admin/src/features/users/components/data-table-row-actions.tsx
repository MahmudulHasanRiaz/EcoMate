import { DotsHorizontalIcon } from '@radix-ui/react-icons'
import { type Row } from '@tanstack/react-table'
import { type AdminTableFeatures } from '@/components/data-table'
import { ShieldOff, UserCheck, UserPen, UserX } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { type UserResponse } from '../api'
import { useUserMutations } from '../hooks'
import { useUsers } from './users-provider'
import { useAuthStore } from '@/stores/auth-store'
import { isOwnerRole } from '@/lib/mfa-policy'

type DataTableRowActionsProps = {
  row: Row<AdminTableFeatures, UserResponse>
}

export function DataTableRowActions({ row }: DataTableRowActionsProps) {
  const { setOpen, setCurrentRow } = useUsers()
  const { deactivateUser, reactivateUser } = useUserMutations()
  const user = row.original
  const currentUser = useAuthStore((state) => state.auth.user)
  const canResetMfa =
    isOwnerRole(currentUser?.role) && currentUser?.id !== user.id
  const isInactive = user.status === 'inactive'
  return (
    <>
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger asChild>
          <Button
            variant='ghost'
            className='flex h-8 w-8 p-0 data-[state=open]:bg-muted'
          >
            <DotsHorizontalIcon className='h-4 w-4' />
            <span className='sr-only'>Open menu</span>
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align='end' className='w-40'>
          <DropdownMenuItem
            onClick={() => {
              setCurrentRow(user)
              setOpen('edit')
            }}
          >
            Edit
            <DropdownMenuShortcut>
              <UserPen size={16} />
            </DropdownMenuShortcut>
          </DropdownMenuItem>
          {canResetMfa && (
            <DropdownMenuItem
              onClick={() => {
                setCurrentRow(user)
                setOpen('reset-mfa')
              }}
            >
              Reset MFA
              <DropdownMenuShortcut>
                <ShieldOff size={16} />
              </DropdownMenuShortcut>
            </DropdownMenuItem>
          )}
          <DropdownMenuSeparator />
          {isInactive ? (
            <DropdownMenuItem
              onClick={() =>
                reactivateUser.mutate({ id: user.id, role: user.role })
              }
            >
              Reactivate
              <DropdownMenuShortcut>
                <UserCheck size={16} />
              </DropdownMenuShortcut>
            </DropdownMenuItem>
          ) : (
            <DropdownMenuItem
              onClick={() => deactivateUser.mutate(user.id)}
              className='text-red-500!'
            >
              Deactivate
              <DropdownMenuShortcut>
                <UserX size={16} />
              </DropdownMenuShortcut>
            </DropdownMenuItem>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    </>
  )
}
