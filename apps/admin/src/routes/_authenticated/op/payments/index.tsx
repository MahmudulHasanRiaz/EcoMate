import { createFileRoute } from '@tanstack/react-router';
import { PaymentsPage } from '@/features/payments';
import { requireFeature } from '@/lib/require-feature'

export const Route = createFileRoute('/_authenticated/op/payments/')({
  beforeLoad: () => requireFeature('admin_payments'),
  component: PaymentsPage,
});
