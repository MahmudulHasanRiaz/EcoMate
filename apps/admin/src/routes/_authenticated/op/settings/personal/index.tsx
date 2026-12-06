import { createFileRoute } from '@tanstack/react-router'
import {
  isPersonalSettingsSection,
  PersonalSettings,
  type PersonalSettingsSection,
} from '@/features/settings/personal-settings'

export const Route = createFileRoute('/_authenticated/op/settings/personal/')({
  validateSearch: (
    search: Record<string, unknown>
  ): { section?: PersonalSettingsSection } => ({
    section: isPersonalSettingsSection(search.section)
      ? search.section
      : undefined,
  }),
  component: PersonalSettingsRoute,
})

function PersonalSettingsRoute() {
  const { section } = Route.useSearch()
  return <PersonalSettings initialSection={section ?? 'profile'} />
}
