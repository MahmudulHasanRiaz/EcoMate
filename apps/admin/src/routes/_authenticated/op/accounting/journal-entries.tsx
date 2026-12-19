import { createFileRoute } from '@tanstack/react-router'
import { JournalEntries } from '@/features/accounting/journal-entries'
import { requireFeature } from '@/lib/require-feature'
export const Route = createFileRoute('/_authenticated/op/accounting/journal-entries')({
  beforeLoad: () => requireFeature('admin_accounting'), component: JournalEntries })
