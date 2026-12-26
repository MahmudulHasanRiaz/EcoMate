import { Link } from '@tanstack/react-router';
import { useAuth } from '../../auth';
import { useLanguage } from '../../lib/i18n';
import type { SettingsSectionProps } from './sections';
import { settingsGroups, visibleSettingsSections } from './sections';

/**
 * Settings landing (audit 2026-12-27: /settings landed on Branding).
 * Text-less index: group label + icon links only, no descriptions.
 * Inaccessible sections stay hidden (visibleSettingsSections).
 */
export function OverviewSection({ settings }: SettingsSectionProps) {
  const { session } = useAuth();
  const { t } = useLanguage();
  const sections = visibleSettingsSections(session?.user.role).filter(
    (section) => section.id !== 'overview',
  );
  return (
    <section className="card">
      <h2>
        {t('Overview')}
        {settings?.maintenance.enabled ? (
          <>
            {' '}
            <span className="badge badge--danger">{t('Maintenance mode is ON')}</span>
          </>
        ) : null}
      </h2>
      {settingsGroups().map((group) => {
        const rows = sections.filter((section) => section.group === group);
        if (rows.length === 0) return null;
        return (
          <div key={group} role="group" aria-label={t(group)}>
            <div className="settings-nav-group-label" aria-hidden="true">
              {t(group)}
            </div>
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fill, minmax(200px, 1fr))',
                gap: 8,
                marginBottom: 16,
              }}
            >
              {rows.map((section) => {
                const Icon = section.icon;
                return (
                  <Link
                    key={section.id}
                    to="/settings/$sectionId"
                    params={{ sectionId: section.id }}
                    className="settings-nav-link"
                    style={{ border: '1px solid var(--em-border)', borderRadius: 4 }}
                  >
                    <Icon size={16} strokeWidth={2} aria-hidden="true" />
                    <span>{t(section.label)}</span>
                  </Link>
                );
              })}
            </div>
          </div>
        );
      })}
    </section>
  );
}
