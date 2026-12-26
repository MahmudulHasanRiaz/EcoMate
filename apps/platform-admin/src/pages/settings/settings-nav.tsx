import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { Search, Settings as SettingsIcon } from 'lucide-react';
import { useLanguage } from '../../lib/i18n';
import { ScrollableTabs } from '../../components/ui';
import { useAuth } from '../../auth';
import { settingsGroups, visibleSettingsSections } from './sections';

/**
 * Settings nav — StackMate SettingsShell pattern: a 240px column beside
 * the main nav rail, with a brand block ("Settings") and the sections
 * grouped under VISIBLE group labels (audit 2026-12-26: 19 flat
 * sections). Desktop only (the shell hides it ≤900px).
 * "← Back to admin" is pinned at the bottom (StackMate pattern) — the
 * main nav rail stays visible beside this column, but the explicit exit
 * link is the spec behaviour.
 */
export function SettingsNav({ activeId }: { activeId: string }) {
  const { session } = useAuth();
  const { t } = useLanguage();
  const [query, setQuery] = useState('');
  const all = visibleSettingsSections(session?.user.role);
  const needle = query.trim().toLowerCase();
  const sections = needle
    ? all.filter(
        (section) =>
          section.label.toLowerCase().includes(needle) ||
          t(section.label).toLowerCase().includes(needle) ||
          section.group.toLowerCase().includes(needle) ||
          t(section.group).toLowerCase().includes(needle),
      )
    : all;
  return (
    <nav className="settings-nav" aria-label="Settings sections">
      <div className="settings-nav-brand">
        <SettingsIcon size={18} strokeWidth={2} aria-hidden="true" />
        <span>{t('Settings')}</span>
      </div>
      <label
        style={{
          display: 'flex', alignItems: 'center', gap: 6,
          margin: '0 8px 8px', padding: '5px 8px',
          border: '1px solid var(--em-border)', borderRadius: 4,
        }}
      >
        <Search size={14} strokeWidth={2} aria-hidden="true" />
        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t('Search settings…')}
          aria-label={t('Search settings…')}
          style={{ border: 0, outline: 0, background: 'transparent', color: 'inherit', width: '100%', font: 'inherit' }}
        />
      </label>
      {sections.length === 0 ? (
        <div className="settings-nav-group-label">{t('No matches')}</div>
      ) : null}
      {settingsGroups().filter((group) => sections.some((s) => s.group === group)).map((group) => (
        <div
          className="settings-nav-group"
          key={group}
          role="group"
          aria-label={t(group)}
        >
          <div className="settings-nav-group-label" aria-hidden="true">
            {t(group)}
          </div>
          {sections.filter((s) => s.group === group).map(
            (section) => {
              const Icon = section.icon;
              const active = section.id === activeId;
              return (
                <Link
                  key={section.id}
                  to="/settings/$sectionId"
                  params={{ sectionId: section.id }}
                  className={`settings-nav-link${active ? ' settings-nav-link--active' : ''}`}
                  aria-current={active ? 'page' : undefined}
                >
                  <Icon size={16} strokeWidth={2} aria-hidden="true" />
                  <span>{t(section.label)}</span>
                </Link>
              );
            },
          )}
        </div>
      ))}
      <Link to="/" className="settings-nav-back">
        ← {t('Back to admin')}
      </Link>
    </nav>
  );
}

/**
 * Mobile settings nav: the same sections as a scrollable tab strip
 * (ScrollableTabs shows ‹ › buttons only while there is overflow).
 * Desktop hides this; the column nav shows instead.
 */
export function SettingsTabs({ activeId }: { activeId: string }) {
  const { session } = useAuth();
  const { t } = useLanguage();
  const sections = visibleSettingsSections(session?.user.role);
  return (
    <div className="settings-tabs">
      <ScrollableTabs label="Settings sections">
        {sections.map((section) => { const Icon = section.icon; return (
          <Link
            key={section.id}
            to="/settings/$sectionId"
            params={{ sectionId: section.id }}
            role="tab"
            aria-selected={section.id === activeId}
            className="tab"
            data-active={section.id === activeId}
          >
            <Icon size={14} strokeWidth={2} aria-hidden="true" /> {t(section.label)}
          </Link>
        ); })}
      </ScrollableTabs>
    </div>
  );
}
