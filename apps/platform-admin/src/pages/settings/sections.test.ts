import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SETTINGS_SECTION,
  getSettingsSection,
  SETTINGS_SECTIONS,
  settingsGroups,
  visibleSettingsSections,
} from './sections';

describe('settings sections registry', () => {
  it('has unique ids, labels, icons, groups and components', () => {
    const ids = SETTINGS_SECTIONS.map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
    const icons = SETTINGS_SECTIONS.map((s) => s.icon);
    expect(new Set(icons).size).toBe(icons.length);
    const labels = SETTINGS_SECTIONS.map((s) => s.label);
    expect(new Set(labels).size).toBe(labels.length);
    for (const section of SETTINGS_SECTIONS) {
      expect(section.label.length).toBeGreaterThan(0);
      expect(section.icon).toBeDefined();
      expect(section.group.length).toBeGreaterThan(0);
      expect(typeof section.component).toBe('function');
    }
  });

  it('covers every section the old single-page settings had, plus Landing, Media storage and SaaS SMTP', () => {
    // The old page had 6 real sections + a Domains link card. Domains is
    // a top-level nav item, not a setting — it is intentionally absent.
    // Landing (Batch 1) is the 7th section; Media storage (media
    // library) is the 8th; SaaS SMTP (email-balance rate + expiry) is
    // the 9th; Ad tracking (CMS batch 2, item 21) is the 10th;
    // Organization limit (Phase 4, D12) is the 11th; SMS gateway +
    // SaaS SMS (SMS-balance rate + expiry) are the 12th and 13th;
    // OAuth providers (Google/GitHub/Facebook) are the 14th;
    // Inbox channel apps (Meta/WhatsApp/TikTok) are the 15th;
    // Media retention (Slice 3) is the 16th; Marketing attribution
    // platform apps are the 17th; Tracking is the 18th;
    // Media retention (Slice 3) is the 16th; Tracking is the 17th;
    // Sales & support inbox (console inbox) is the 19th;
    // Security (MFA policy) is the 20th; EcoMate Website
    // lifecycle (Phase 5) is the 21st; Template releases (T3/S6) is the 22nd.
    expect(SETTINGS_SECTIONS.map((s) => s.id).sort()).toEqual([
      'ad-tracking',
      'branding',
      'console-inbox',
      'inbox-channels',
      'landing',
      'maintenance',
      'marketing-attribution',
      'media',
      'oauth',
      'organization-limit',
      'payment-methods',
      'retention',
      'saas-sms',
      'saas-smtp',
      'security',
      'sms-gateway',
      'smtp',
      'tax',
      'template-releases',
      'tracking',
      'trial',
      'website-lifecycle',
    ]);
  });

  it('defaults to the first section and looks up by id', () => {
    expect(DEFAULT_SETTINGS_SECTION.id).toBe('branding');
    expect(getSettingsSection('smtp')?.label).toBe('Platform email (SMTP)');
    expect(getSettingsSection('nope')).toBeUndefined();
    expect(getSettingsSection(undefined)).toBeUndefined();
  });

  it('hides Security entirely for non-SUPERADMIN roles', () => {
    expect(
      visibleSettingsSections('SUPERADMIN').some((s) => s.id === 'security'),
    ).toBe(true);
    for (const role of ['BILLING', 'SUPPORT', 'READONLY', undefined]) {
      expect(
        visibleSettingsSections(role).some((s) => s.id === 'security'),
      ).toBe(false);
    }
    expect(getSettingsSection('security')?.group).toBe('Auth');
  });

  it('groups render in first-seen order', () => {
    expect(settingsGroups()).toEqual([
      'General',
      'Billing',
      'Email',
      'SMS',
      'Auth',
      'Inbox',
      'Marketing',
      'Platform',
      'Website',
    ]);
    // Inbox/Marketing never sit under Auth (cycle-10 regroup).
    expect(getSettingsSection('inbox-channels')?.group).toBe('Inbox');
    expect(getSettingsSection('console-inbox')?.group).toBe('Inbox');
    expect(getSettingsSection('marketing-attribution')?.group).toBe(
      'Marketing',
    );
  });
});
