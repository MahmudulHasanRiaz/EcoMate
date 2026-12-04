import { createFileRoute } from '@tanstack/react-router'

// Unified Inbox Workplace ships with the Unified Inbox roadmap item
// (docs/remaining-work-roadmap.md §7). Until then this route stays a
// truthful placeholder — no fake conversations, no dead buttons.
export const Route = createFileRoute('/_authenticated/op/chats/')({
  component: () => (
    <div className='flex h-full flex-col items-center justify-center gap-1 p-6 text-center'>
      <p className='text-sm font-medium text-foreground'>Messaging inbox</p>
      <p className='text-sm text-muted-foreground'>
        Not available yet — the Unified Inbox Workplace is a planned add-on.
      </p>
    </div>
  ),
})
