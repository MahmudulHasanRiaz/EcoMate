import { describe, expect, it } from 'vitest';
import {
  addOnMatchesFilter,
  humaniseSlug,
  shouldWarnOnNavigate,
} from './settings-dirty';
import { settingsSectionMatches } from '../pages/settings/settings-nav';

describe('shouldWarnOnNavigate', () => {
  const base = {
    dirty: true,
    currentPath: '/settings/trial',
    origin: 'https://console.example',
  };
  it('warns on leaving a dirty section', () => {
    expect(
      shouldWarnOnNavigate({ ...base, targetHref: '/settings/oauth' }),
    ).toBe(true);
    expect(shouldWarnOnNavigate({ ...base, targetHref: '/' })).toBe(true);
  });
  it('never warns when clean, same-page, or external', () => {
    expect(
      shouldWarnOnNavigate({
        ...base,
        dirty: false,
        targetHref: '/settings/oauth',
      }),
    ).toBe(false);
    expect(
      shouldWarnOnNavigate({ ...base, targetHref: '/settings/trial#x' }),
    ).toBe(false);
    expect(
      shouldWarnOnNavigate({
        ...base,
        targetHref: 'https://other.example/settings/oauth',
      }),
    ).toBe(false);
    expect(shouldWarnOnNavigate({ ...base, targetHref: null })).toBe(false);
  });
});

describe('trial add-on filter + slug humanise', () => {
  it('humanises slugs', () => {
    expect(humaniseSlug('admin-courier')).toBe('Admin Courier');
    expect(humaniseSlug('pos')).toBe('Pos');
  });
  it('matches by name or humanised slug', () => {
    const addOn = { name: 'Courier Suite', slug: 'admin-courier' };
    expect(addOnMatchesFilter(addOn, 'courier')).toBe(true);
    expect(addOnMatchesFilter(addOn, 'admin courier')).toBe(true);
    expect(addOnMatchesFilter(addOn, 'sms')).toBe(false);
    expect(addOnMatchesFilter(addOn, '')).toBe(true);
  });
});

describe('settingsSectionMatches', () => {
  it('matches label and group', () => {
    const section = { label: 'Inbox channels', group: 'Inbox' };
    expect(settingsSectionMatches(section, 'inbox')).toBe(true);
    expect(settingsSectionMatches(section, 'auth')).toBe(false);
    expect(settingsSectionMatches(section, '')).toBe(true);
  });
});
