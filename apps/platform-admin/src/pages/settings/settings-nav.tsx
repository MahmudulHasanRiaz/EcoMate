import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { Settings as SettingsIcon } from 'lucide-react';
import { ScrollableTabs } from '../../components/ui';
import { useAuth } from '../../auth';
import { settingsGroups, visibleSettingsSections } from './sections';
import { fuzzyIncludes } from '../../lib/search';

/** Search synonyms per section id — "smtp"/"mail" must find the
 *  email section even though the label says Platform email. */
export const SETTINGS_SEARCH_KEYWORDS: Record<string, string> = {
  smtp: 'smtp mail email server host port tls',
  'saas-smtp': 'smtp mail email pricing tenant',
  'sms-gateway': 'sms gateway provider sender otp',
  'saas-sms': 'sms pricing tenant',
  oauth: 'oauth google github facebook login sign-in',
  security: 'mfa 2fa two factor password policy',
  branding: 'logo name colour color favicon',
  'payment-methods': 'bkash nagad bank gateway payment',
  tax: 'vat tax',
  trial: 'trial days grace',
  maintenance: 'maintenance mode down',
  media: 'media storage r2 upload',
  landing: 'landing website homepage',
  'inbox-channels': 'messenger whatsapp instagram meta channels',
  'console-inbox': 'support sales inbox chat',
  retention: 'media retention delete expiry',
  'organization-limit': 'organization org limit tenants',
  'marketing-attribution': 'ads meta attribution capi pixel',
  'ad-tracking': 'meta capi tiktok pixel token ads',
  tracking: 'analytics pixel gtm own site',
};

/** Nav search match: section label or group, any case. */
export function settingsSectionMatches(
  section: { label: string; group: string; id?: string },
  query: string,
): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const haystack = `${section.label} ${section.group} ${section.id ?? ''} ${SETTINGS_SEARCH_KEYWORDS[section.id ?? ''] ?? ''}`;
  return q
    .split(/\s+/)
    .every((token) => fuzzyIncludes(haystack, token));
}

/**
 * Settings nav — StackMate SettingsShell pattern: a 240px column beside
 * the main nav rail, with a brand block ("Settings") and the sections
 * grouped under VISIBLE group labels (audit 2026-12-26: 19 flat
 * sections). Desktop only (the shell hides it ≤900px).
 * "← Back to admin" is pinned at the bottom (StackMate pattern) — the
 * main nav rail stays visible beside this column, but the explicit exit
 * link is the spec behaviour. Search filters sections/groups
 * (cycle-10: 20 sections, no way to find one).
 */
export function SettingsNav({ activeId }: { activeId: string }) {
  const { session } = useAuth();
  const [query, setQuery] = useState('');
  const sections = visibleSettingsSections(session?.user.role).filter(
    (section) => settingsSectionMatches(section, query),
  );
  return (
    <nav className="settings-nav" aria-label="Settings sections">
      <div className="settings-nav-brand">
        <SettingsIcon size={18} strokeWidth={2} aria-hidden="true" />
        <span>Settings</span>
      </div>
      <div className="settings-nav-search">
        <input
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="Search settings…"
          aria-label="Search settings sections"
          autoComplete="off"
        />
      </div>
      {sections.length === 0 ? (
        <p className="settings-nav-empty">No settings match.</p>
      ) : null}
      {settingsGroups().map((group) => {
        const groupSections = sections.filter((s) => s.group === group);
        if (groupSections.length === 0) return null;
        return (
          <div
            className="settings-nav-group"
            key={group}
            role="group"
            aria-label={group}
          >
            <div className="settings-nav-group-label" aria-hidden="true">
              {group}
            </div>
            {groupSections.map((section) => {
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
                  <span>{section.label}</span>
                </Link>
              );
            })}
          </div>
        );
      })}
      <Link to="/" className="settings-nav-back">
        ← Back to admin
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
  const [query, setQuery] = useState('');
  const sections = visibleSettingsSections(session?.user.role).filter(
    (section) => settingsSectionMatches(section, query),
  );
  return (
    <div className="settings-tabs">
      <div className="settings-nav-search">
        <input
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="Search settings…"
          aria-label="Search settings sections"
          autoComplete="off"
        />
      </div>
      {sections.length === 0 ? (
        <p className="settings-nav-empty">No settings match.</p>
      ) : (
        <ScrollableTabs label="Settings sections">
          {sections.map((section) => (
            <Link
              key={section.id}
              to="/settings/$sectionId"
              params={{ sectionId: section.id }}
              role="tab"
              aria-selected={section.id === activeId}
              className="tab"
              data-active={section.id === activeId}
            >
              {section.label}
            </Link>
          ))}
        </ScrollableTabs>
      )}
    </div>
  );
}
