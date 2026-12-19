import { createFileRoute } from '@tanstack/react-router';
import { DuplicationReviewPage } from '@/features/dispatch/duplication-review';
import { requireFeature } from '@/lib/require-feature'

export const Route = createFileRoute('/_authenticated/op/dispatch/duplicate-review/')({
  beforeLoad: () => requireFeature('admin_dispatch'),
  component: DuplicationReviewPage,
});
