import { createFileRoute, redirect } from '@tanstack/react-router'
import {
  isSubscriptionTab,
  type SubscriptionTab,
} from '@/features/settings/subscription'

// C6: the hub moved out of Settings to /mon/subscription — keep the old
// URL working (bookmarks, in-app links), carrying the tab across.
export const Route = createFileRoute('/_authenticated/mon/settings/subscription/')({
  validateSearch: (search: Record<string, unknown>): { tab?: SubscriptionTab } => ({
    tab: isSubscriptionTab(search.tab) ? search.tab : undefined,
  }),
  beforeLoad: ({ search }) => {
    throw redirect({ to: '/mon/subscription', search })
  },
})
