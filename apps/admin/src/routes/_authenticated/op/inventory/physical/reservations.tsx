import { createFileRoute } from '@tanstack/react-router'
import { requireFeature } from '@/lib/require-feature'
import { ReservationDashboard } from '@/features/inventory/reservation-dashboard'

export const Route = createFileRoute('/_authenticated/op/inventory/physical/reservations')({
  beforeLoad: () => requireFeature('admin_advanced_inventory'),
  component: ReservationDashboard,
})
