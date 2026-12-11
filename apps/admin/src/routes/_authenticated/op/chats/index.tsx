import { createFileRoute, redirect } from '@tanstack/react-router'

// The Unified Inbox workspace lives at /inbox; this legacy placeholder
// path now forwards there (the inbox page itself shows the locked
// add-on state when the tenant does not have the feature).
export const Route = createFileRoute('/_authenticated/op/chats/')({
  beforeLoad: () => {
    throw redirect({ to: '/inbox' })
  },
})
