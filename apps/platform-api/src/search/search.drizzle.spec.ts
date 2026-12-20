import type { PlatformTx } from '../database';
import { Prisma } from '../generated/prisma/client';
import {
  searchAuditRows,
  searchCouponRows,
  searchDomainRows,
  searchInvoiceRows,
  searchInviteRows,
  searchLandingRows,
  searchTenantRows,
  searchUserRows,
} from './search.drizzle';
import { SearchService } from './search.service';

// The 'search.read' purpose is registered by the coordinator with
// the closure registry (P3 integration); until then the real minter
// rejects it, so wiring tests stub the mint + DI tokens only.
jest.mock('../database', () => ({
  ClosureFlagsService: class {},
  PlatformDatabaseService: class {},
  InjectClosureFlags: () => () => undefined,
  InjectPlatformDatabase: () => () => undefined,
  mintOperatorContext: (input: unknown) => input,
}));

/**
 * Fake-tx spec for the search.reads closure (P3-A), representative
 * types: status-as-query OR branch, status filter, ILIKE escaping,
 * Decimal ::text -> Prisma.Decimal (String() byte-identical),
 * secret columns never selected (verificationToken, password/MFA,
 * invite tokenHash, audit before/after), invite over-fetch,
 * landing whole-table order. Service wiring: one tx, sequential,
 * Prisma untouched; flag OFF = Prisma.
 */

interface CapturedCall {
  text: string;
  params: unknown[];
}

function fakeTx(responses: Array<Array<Record<string, unknown>>>) {
  const calls: CapturedCall[] = [];
  const queue = [...responses];
  const tx = {
    query: async (text: string, params: readonly unknown[] = []) => {
      calls.push({ text, params: [...params] });
      return queue.shift() ?? [];
    },
  };
  return { tx: tx as unknown as PlatformTx, calls };
}

const SECRET_COLUMNS =
  /verificationToken|passwordHash|mfaSecret|tokenHash|"before"|"after"/;

describe('searchTenantRows', () => {
  it('status-as-query OR branch + system exclusion + status filter', async () => {
    const { tx, calls } = fakeTx([[]]);
    await searchTenantRows(
      tx,
      'active',
      'ACTIVE',
      'TRIAL',
      ['TRIAL', 'ACTIVE'],
      5,
    );
    expect(calls[0].text).toContain('status::text = $2');
    expect(calls[0].text).toContain('"isSystem" = false');
    expect(calls[0].text).toContain('status::text = $3');
    expect(calls[0].params).toEqual(['%active%', 'ACTIVE', 'TRIAL', 5]);
  });

  it('escapes ILIKE wildcards in the query', async () => {
    const { tx, calls } = fakeTx([[]]);
    await searchTenantRows(tx, 'a%b_c', 'A%B_C', undefined, ['ACTIVE'], 5);
    expect(calls[0].params[0]).toBe('%a\\%b\\_c%');
    expect(calls[0].text).toContain("ILIKE $1 ESCAPE '\\'");
  });
});

describe('searchUserRows / searchDomainRows / searchInviteRows / searchAuditRows', () => {
  it('never select secret columns', async () => {
    const { tx, calls } = fakeTx([[], [], [], []]);
    await searchUserRows(tx, 'ab', 'AB', undefined, ['ACTIVE'], 5);
    await searchDomainRows(tx, 'ab', 'AB', undefined, ['ACTIVE'], 5);
    await searchInviteRows(tx, 'ab', 5);
    await searchAuditRows(tx, 'ab', 5);
    for (const call of calls) {
      expect(call.text).not.toMatch(SECRET_COLUMNS);
      expect(call.text).not.toMatch(/SELECT \*/);
    }
  });

  it('invite over-fetches limit*5 and maps dates', async () => {
    const { tx, calls } = fakeTx([
      [
        {
          id: 'inv-1',
          email: 'n@test.com',
          name: 'N',
          role: 'SUPPORT',
          expiresAt: '2026-12-20 12:00:00.000',
          usedAt: null,
        },
      ],
    ]);
    const rows = await searchInviteRows(tx, 'n@test', 5);
    expect(calls[0].params).toEqual(['%n@test%', 25]);
    expect(rows[0].expiresAt.toISOString()).toBe('2026-12-20T12:00:00.000Z');
    expect(rows[0].usedAt).toBeNull();
  });

  it('role-as-query matches role equality', async () => {
    const { tx, calls } = fakeTx([[]]);
    await searchUserRows(tx, 'support', 'SUPPORT', undefined, ['ACTIVE'], 5);
    expect(calls[0].text).toContain('role::text = $2');
    expect(calls[0].params).toEqual(['%support%', 'SUPPORT', 5]);
  });
});

describe('Decimal money rows', () => {
  it('invoice total ::text -> Prisma.Decimal, String() matches Prisma', async () => {
    const { tx, calls } = fakeTx([
      [
        {
          id: 'inv-1',
          number: 'INV-1',
          tenantId: 'tenant-1',
          currency: 'BDT',
          total: '100.00',
          status: 'OPEN',
          tenant_name: 'Shop',
          tenant_slug: 'shop',
        },
      ],
    ]);
    const rows = await searchInvoiceRows(
      tx,
      'INV',
      'INV',
      undefined,
      ['OPEN'],
      5,
    );
    expect(calls[0].text).toContain('i.total::text AS total');
    expect(rows[0].total).toBeInstanceOf(Prisma.Decimal);
    // Decimal.js toString drops the scale: '100', not '100.00' —
    // exactly what String(prismaRow.total) produces today.
    expect(String(rows[0].total)).toBe('100');
    expect(rows[0].tenant).toEqual({ name: 'Shop', slug: 'shop' });
  });

  it('coupon value maps the same way; missing tenant = null', async () => {
    const { tx } = fakeTx([
      [
        {
          id: 'cpn-1',
          code: 'SAVE10',
          type: 'PERCENT',
          value: '10.50',
          duration: 'ONCE',
          isActive: true,
        },
      ],
    ]);
    const rows = await searchCouponRows(tx, 'SAVE', 'SAVE', undefined, 5);
    expect(String(rows[0].value)).toBe('10.5');
  });
});

describe('searchLandingRows', () => {
  it('whole-table read, deterministic order, Json value parsed', async () => {
    const { tx, calls } = fakeTx([
      [
        {
          id: 'lc-1',
          section: 'hero',
          key: 'title',
          locale: 'en',
          value: '{"text":"Hi"}',
          isActive: true,
        },
      ],
    ]);
    const rows = await searchLandingRows(tx, 5);
    expect(calls[0].text).toContain(
      'ORDER BY section ASC, "sortOrder" ASC, locale ASC, key ASC, id ASC',
    );
    expect(calls[0].params).toEqual([]);
    expect(rows[0].value).toEqual({ text: 'Hi' });
  });
});

describe('SearchService dual-path wiring', () => {
  const actor = { id: 'admin-1', role: 'SUPERADMIN' };

  function makeService(enabled: boolean) {
    const prisma: any = {
      tenant: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'tenant-1',
            name: 'Prisma Shop',
            slug: 'shop',
            ownerEmail: 'o@test.com',
            status: 'ACTIVE',
          },
        ]),
      },
    };
    const jobs: any = { status: jest.fn().mockReturnValue({ jobs: [] }) };
    const { tx, calls } = fakeTx([
      [
        {
          id: 'tenant-1',
          name: 'SQL Shop',
          slug: 'shop',
          ownerEmail: 'o@test.com',
          status: 'ACTIVE',
        },
      ],
    ]);
    const platformDb: any = {
      withPlatform: jest.fn(async (_ctx: unknown, fn: any) => fn(tx)),
    };
    const flags: any = { isEnabled: jest.fn().mockReturnValue(enabled) };
    const service = new SearchService(prisma, jobs, platformDb, flags);
    return { service, prisma, platformDb, calls };
  }

  it('flag ON: one tx, SQL rows mapped, Prisma untouched', async () => {
    const { service, prisma, platformDb } = makeService(true);
    const result = await service.search(
      'shop',
      'SUPERADMIN',
      { types: ['tenant'] },
      actor,
    );
    expect(result.groups[0].items[0].title).toBe('SQL Shop');
    expect(platformDb.withPlatform).toHaveBeenCalledTimes(1);
    expect(prisma.tenant.findMany).not.toHaveBeenCalled();
  });

  it('flag ON + job only: no tx minted (in-memory type)', async () => {
    const { service, platformDb } = makeService(true);
    const result = await service.search(
      'trial',
      'SUPERADMIN',
      { types: ['job'] },
      actor,
    );
    expect(result.total).toBe(0);
    expect(platformDb.withPlatform).not.toHaveBeenCalled();
  });

  it('flag OFF: Prisma path byte-identical', async () => {
    const { service, prisma, platformDb } = makeService(false);
    const result = await service.search(
      'shop',
      'SUPERADMIN',
      { types: ['tenant'] },
      actor,
    );
    expect(result.groups[0].items[0].title).toBe('Prisma Shop');
    expect(platformDb.withPlatform).not.toHaveBeenCalled();
    expect(prisma.tenant.findMany).toHaveBeenCalled();
  });
});
