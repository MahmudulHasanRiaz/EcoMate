import { createFileRoute } from '@tanstack/react-router'
import {
  SubscriptionSettings,
  isSubscriptionTab,
  type SubscriptionTab,
} from '@/features/settings/subscription'

// C6: the Subscription & Billing hub lives here now — a dedicated
// top-level section in the tenant admin dashboard, out of Settings.
export const Route = createFileRoute('/_authenticated/mon/subscription/')({
  component: SubscriptionRoute,
  validateSearch: (search: Record<string, unknown>): { tab?: SubscriptionTab } => ({
    tab: isSubscriptionTab(search.tab) ? search.tab : undefined,
  }),
})

function SubscriptionRoute() {
  const { tab } = Route.useSearch()
  return <SubscriptionSettings initialTab={tab} />
}
