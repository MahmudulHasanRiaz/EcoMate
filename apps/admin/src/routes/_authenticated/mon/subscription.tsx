import { createFileRoute } from '@tanstack/react-router'
import {
  SubscriptionSettings,
  isSubscriptionTab,
  type SubscriptionTab,
} from '@/features/settings/subscription'

// C6: Subscription hub lives at /mon/subscription (moved out of Settings).
export const Route = createFileRoute('/_authenticated/mon/subscription')({
  component: SubscriptionRoute,
  validateSearch: (search: Record<string, unknown>): { tab?: SubscriptionTab } => ({
    tab: isSubscriptionTab(search.tab) ? search.tab : undefined,
  }),
})

function SubscriptionRoute() {
  const { tab } = Route.useSearch()
  return <SubscriptionSettings initialTab={tab} />
}
