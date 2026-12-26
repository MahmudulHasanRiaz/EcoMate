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

import { auditTenantLabel, dedupeAuditEntries } from './audit';
import type { AuditLogEntry } from '../types';

function entry(partial: Partial<AuditLogEntry>): AuditLogEntry {
  return {
    id: 'x',
    actorType: 'system',
    actorId: null,
    actor: null,
    tenantId: null,
    tenant: null,
    action: 'tls.renewed',
    entity: 'Domain',
    entityId: 'd1',
    before: null,
    after: null,
    ip: null,
    userAgent: null,
    createdAt: '2026-12-23T10:15:30.000Z',
    ...partial,
  } as AuditLogEntry;
}

describe('dedupeAuditEntries + auditTenantLabel', () => {
  it('collapses exact duplicates in the same minute with a count', () => {
    const rows = dedupeAuditEntries([
      entry({ id: '1' }),
      entry({ id: '2' }),
      entry({ id: '3', createdAt: '2026-12-23T10:16:00.000Z' }),
      entry({ id: '4', action: 'tenant.created' }),
    ]);
    expect(rows.map((r) => [r.entry.id, r.count])).toEqual([
      ['1', 2],
      ['3', 1],
      ['4', 1],
    ]);
  });
  it('tenant column falls back to Tenant entity id', () => {
    expect(
      auditTenantLabel(
        entry({
          entity: 'Tenant',
          entityId: '3f9a1c2e-1111-4222-8333-444455556666',
        }),
      ),
    ).toBe('Tenant 3f9a1c2e…');
    expect(
      auditTenantLabel(
        entry({ tenant: { id: 't', slug: 's', name: 'ZAMMAM' } }),
      ),
    ).toBe('ZAMMAM');
    expect(auditTenantLabel(entry({}))).toBe('—');
  });
});
