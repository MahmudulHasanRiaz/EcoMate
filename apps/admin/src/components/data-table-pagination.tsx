import { ChevronLeftIcon, ChevronRightIcon } from '@radix-ui/react-icons'
import { Button } from '@/components/ui/button'
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/tooltip'

type Props = {
  page: number
  totalPages: number
  total: number
  onPageChange: (page: number) => void
}

export function DataTablePagination({ page, totalPages, total, onPageChange }: Props) {
  // Nothing to paginate: never render "Page 1 of 0" under an empty state.
  if (total <= 0 || totalPages <= 0) return null
  const current = Math.min(Math.max(page, 1), totalPages)
  return (
    <TooltipProvider delayDuration={200}>
    <div className='flex items-center justify-between px-2 py-2'>
      <p className='text-sm text-muted-foreground'>{total} total</p>
      <div className='flex items-center gap-2'>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              variant='outline'
              className='h-8 w-8 p-0'
              aria-label='Previous page'
              disabled={current <= 1}
              onClick={() => onPageChange(current - 1)}
            >
              <ChevronLeftIcon className='h-4 w-4' aria-hidden />
            </Button>
          </TooltipTrigger>
          <TooltipContent>Previous page</TooltipContent>
        </Tooltip>
        <span className='text-sm text-muted-foreground' aria-live='polite'>
          Page {current} of {totalPages}
        </span>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              variant='outline'
              className='h-8 w-8 p-0'
              aria-label='Next page'
              disabled={current >= totalPages}
              onClick={() => onPageChange(current + 1)}
            >
              <ChevronRightIcon className='h-4 w-4' aria-hidden />
            </Button>
          </TooltipTrigger>
          <TooltipContent>Next page</TooltipContent>
        </Tooltip>
      </div>
    </div>
    </TooltipProvider>
  )
}
