import { NotFoundException } from '@nestjs/common';
import {
  AUDIT_EXPORT_ROW_CAP,
  AuditQueryService,
  csvCell,
} from './audit-query.service';
import { attachSqlFake, withActor, SQL_FAKE_ACTOR } from '../__tests__/sql-fake';

function makeRow(overrides: any = {}) {
  return {
    id: 'log-1',
    actorType: 'PLATFORM',
    actorId: 'user-1',
    actor: { id: 'user-1', email: 'admin@ecomate.test', name: 'Admin' },
    tenantId: null,
    tenant: null,
    action: 'users.create',
    entity: 'PlatformUser',
    entityId: 'user-2',
    before: null,
    after: { email: 'new@ecomate.test' },
    ip: '127.0.0.1',
    userAgent: 'test',
    createdAt: new Date('2026-11-16T10:00:00Z'),
    ...overrides,
  };
}

function makeService() {
  const prisma: any = {
    auditLog: {
      findMany: jest.fn().mockResolvedValue([makeRow()]),
      findUnique: jest.fn().mockResolvedValue(makeRow()),
      count: jest.fn().mockResolvedValue(1),
    },
  };
  prisma.$transaction = jest.fn(async (input: any) => Promise.all(input));
  return { prisma, service: withActor(new AuditQueryService(attachSqlFake(prisma) as any)) };
}

describe('AuditQueryService', () => {
  it('lists with filters, search and page meta', async () => {
    const { service, prisma } = makeService();

    const result = await service.list({
      page: '1',
      limit: '20',
      actorId: 'user-1',
      action: 'users',
      from: '2026-11-01T00:00:00Z',
      to: '2026-11-30T00:00:00Z',
      search: 'PlatformUser',
    });

    const listCall = prisma.__sqlCalls.find((c: any) =>
      /FROM "AuditLog"/.test(c.sql) && /LIMIT/.test(c.sql),
    );
    expect(listCall.sql).toContain('a."actorId" = $1');
    expect(listCall.sql).toContain('a.action ILIKE');
    expect(listCall.sql).toContain('a."createdAt" >=');
    expect(listCall.sql).toContain('a."createdAt" <=');
    expect(listCall.sql).toContain(
      '(a.action ILIKE $5 ESCAPE',
    );
    expect(listCall.sql).toContain('OR a.entity ILIKE $5');
    expect(listCall.sql).toContain('ORDER BY a."createdAt" DESC');
    expect(listCall.params).toEqual([
      'user-1',
      '%users%',
      '2026-11-01T00:00:00.000',
      '2026-11-30T00:00:00.000',
      '%PlatformUser%',
      20,
      0,
    ]);
    expect(result.meta).toEqual({
      page: 1,
      limit: 20,
      total: 1,
      totalPages: 1,
    });
  });

  it('ignores unparseable from/to dates instead of crashing', async () => {
    const { service, prisma } = makeService();

    await service.list({ from: 'not-a-date', to: 'also-not-a-date' });

    const listCall = prisma.__sqlCalls.find((c: any) =>
      /FROM "AuditLog"/.test(c.sql) && /LIMIT/.test(c.sql),
    );
    expect(listCall.sql).not.toContain('"createdAt" >=');
    expect(listCall.sql).not.toContain('"createdAt" <=');
  });

  it('returns one entry and 404s on a missing id', async () => {
    const { service, prisma } = makeService();

    const row = await service.detail('log-1');
    expect(row.id).toBe('log-1');

    prisma.auditLog.findUnique.mockResolvedValue(null);
    await expect(service.detail('missing')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('caps exports and flags truncation', async () => {
    const { service, prisma } = makeService();

    const normal = await service.exportRows({});
    expect(normal.truncated).toBe(false);
    expect(normal.rows).toHaveLength(1);

    prisma.auditLog.findMany.mockResolvedValue(
      Array.from({ length: AUDIT_EXPORT_ROW_CAP + 1 }, (_, i) =>
        makeRow({ id: `log-${i}` }),
      ),
    );
    const capped = await service.exportRows({});
    expect(capped.truncated).toBe(true);
    expect(capped.rows).toHaveLength(AUDIT_EXPORT_ROW_CAP);
    const exportCalls = prisma.__sqlCalls.filter((c: any) =>
      /FROM "AuditLog"/.test(c.sql) && /LIMIT/.test(c.sql),
    );
    expect(
      exportCalls.some((c: any) => c.params.includes(AUDIT_EXPORT_ROW_CAP + 1)),
    ).toBe(true);
  });

  it('builds RFC-4180 CSV with quoting and JSON payloads', () => {
    const { service } = makeService();

    const csv = service.toCsv([
      makeRow({
        action: 'note, with "quotes"',
        after: { note: 'line1\nline2' },
        actor: { email: 'a@b.test', name: 'A, B' },
      }),
    ]);

    const lines = csv.split('\n');
    expect(lines[0]).toContain('id,createdAt,actorType,actorId,actorEmail');
    expect(csv).toContain('"note, with ""quotes"""');
    expect(csv).toContain('"A, B"');
    expect(csv).toContain('"{""note"":""line1\\nline2""}"');
  });

  it('neutralises formula injection in attacker-controlled fields', () => {
    const { service } = makeService();
    const csv = service.toCsv([
      makeRow({
        action: '=2+5+cmd',
        userAgent: '\t@SUM(1+1)',
        actor: { email: 'a@b.test', name: '  +HYPERLINK("https://evil.test")' },
        tenant: { slug: 'acme', name: '-Acme' },
      }),
    ]);
    expect(csv).toContain("'=2+5+cmd");
    expect(csv).toContain("'\t@SUM(1+1)");
    expect(csv).toContain("'  +HYPERLINK");
    expect(csv).not.toMatch(/(^|,)=2\+5/m);
  });

  it('csvCell handles plain, empty and numeric values', () => {
    expect(csvCell('plain')).toBe('plain');
    expect(csvCell(null)).toBe('');
    expect(csvCell(undefined)).toBe('');
    expect(csvCell(42)).toBe('42');
    expect(csvCell(true)).toBe('true');
    expect(csvCell('has,comma')).toBe('"has,comma"');
  });
});
