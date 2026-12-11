import { createFileRoute } from '@tanstack/react-router'
import { BackupSettings } from '@/features/settings/backup/backup-settings'
import { requireFeature } from '@/lib/require-feature'

export const Route = createFileRoute('/_authenticated/mon/settings/backup/')({
  // Backup is a separate add-on: a tenant without the db_backup feature
  // never reaches this page — same pattern as the SMTP settings route.
  beforeLoad: () => requireFeature('db_backup'),
  component: BackupSettings,
})
