import { describe, expect, it } from 'vitest';
import { auditPayloadText, auditQueryString } from './audit';

describe('auditQueryString', () => {
  it('skips empty filters and encodes values', () => {
    expect(
      auditQueryString({ action: 'users.create', entity: '', page: 2 }),
    ).toBe('?action=users.create&page=2');
    expect(auditQueryString({})).toBe('');
    expect(auditQueryString({ search: 'a b&c' })).toBe('?search=a+b%26c');
  });
});

describe('auditPayloadText', () => {
  it('renders JSON and placeholders', () => {
    expect(auditPayloadText(null)).toBe('—');
    expect(auditPayloadText({ a: 1 })).toBe('{\n  "a": 1\n}');
  });
});

import {
  auditActionLabel,
  auditActorLabel,
  normalizeAuditPage,
} from './audit';

describe('audit normalisation + labels', () => {
  it('accepts missing meta and humanises raw keys / UUID actors', () => {
    const page = normalizeAuditPage({
      data: [
        {
          id: 'e1',
          action: 'users.create',
          entity: 'PlatformUser',
          actorId: '3f9a1c2e-1111-4222-8333-444455556666',
          actor: null,
        },
      ],
    });
    expect(page.meta.total).toBe(1);
    expect(auditActionLabel(page.data[0].action)).toBe('Users · Create');
    expect(auditActorLabel(page.data[0])).toBe('3f9a1c2e…');
    expect(
      auditActorLabel({ actor: { name: 'Boss', email: 'b@x', id: '1' } }),
    ).toBe('Boss');
    expect(normalizeAuditPage(undefined).data).toEqual([]);
  });
});

import { filterAuditEntries } from './audit';
describe('filterAuditEntries', () => {
  it('search actually filters', () => {
    const rows = [
      { action: 'tenant.create', entity: 'Tenant', tenant: { name: 'Canary', slug: 'canary' } },
      { action: 'user.create', entity: 'PlatformUser', tenant: null },
    ];
    expect(filterAuditEntries(rows, { search: 'canary' })).toHaveLength(1);
    expect(filterAuditEntries(rows, { search: 'zzz' })).toHaveLength(0);
    expect(filterAuditEntries(rows, { action: 'user' })).toHaveLength(1);
  });
});
