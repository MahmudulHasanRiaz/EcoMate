import { ConflictException, NotFoundException } from '@nestjs/common';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { DesignationsService } from '../designations.service';

/**
 * Dual-path write tests (packet16-J, 'designations.writes').
 * Selection through the real ClosureFlagsService with an injected
 * registry (shipped registry entry lands in the packet16
 * integration packet). Fakes only for Prisma/DatabaseService: flag
 * selection, SQL/parameter shape, error mapping — NOT golden proof
 * (DEC-22; packet16j golden spec covers real-DB equivalence).
 */

const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const OTHER_TENANT_ID = '99999999-8888-4777-a666-555555555555';

const rawRow = {
  tenantId: TENANT_ID,
  id: 'desig-1',
  name: 'Developer',
  slug: 'developer',
  level: 1,
  isActive: true,
  createdAt: new Date('2026-12-01T10:00:00.000Z'),
  updatedAt: new Date('2026-12-02T11:30:00.000Z'),
};

const REGISTRY = {
  'designations.reads': {
    owner: 'drizzle-migration',
    description: 'test registry entry',
    expiry: 'test',
  },
  'designations.writes': {
    owner: 'drizzle-migration',
    description: 'test registry entry',
    expiry: 'test',
  },
};

function makeFlags(env: Record<string, string>): ClosureFlagsService {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTRY,
    auditLog: () => {},
    warnLog: () => {},
  });
}

function writesEnabled(): ClosureFlagsService {
  return makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: 'designations.writes',
  });
}

type Handler = (text: string, params?: unknown[]) => Record<string, unknown>[];

function makeDatabase(handler: Handler) {
  const calls: Array<{ text: string; params?: unknown[] }> = [];
  const options: unknown[] = [];
  const query = jest.fn(async (text: string, params?: unknown[]) => {
    calls.push({ text, params });
    return handler(text, params);
  });
  const withTenant = jest.fn(
    async (
      _tenantId: string,
      fn: (tx: { query: typeof query }) => Promise<unknown>,
      opts?: unknown,
    ) => {
      options.push(opts);
      return fn({ query });
    },
  );
  const readTenantPipelined = jest.fn(
    async (_t: string, q: { text: string; params?: unknown[] }) =>
      query(q.text, q.params),
  );
  return {
    database: { withTenant, readTenantPipelined },
    withTenant,
    readTenantPipelined,
    calls,
    options,
  };
}

function makePrisma() {
  return {
    designation: {
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue(rawRow),
      update: jest.fn().mockResolvedValue(rawRow),
      delete: jest.fn().mockResolvedValue(rawRow),
    },
    employee: { count: jest.fn().mockResolvedValue(0) },
  };
}

function inTenant<T>(fn: () => Promise<T>, tenantId = TENANT_ID): Promise<T> {
  return runWithTenant({ tenantId, slug: 'test' }, fn);
}

/** Handler: pre-checks empty, writes return the row. */
const happy: Handler = (text) =>
  text.includes('count(*)')
    ? [{ count: 0 }]
    : text.startsWith('SELECT d.id')
      ? text.includes('d.name')
        ? []
        : [{ id: 'desig-1' }]
      : [rawRow];

describe('DesignationsService writes closure selection', () => {
  it('default off: create/update/remove stay on Prisma, database untouched', async () => {
    const prisma = makePrisma();
    prisma.designation.findFirst
      .mockResolvedValueOnce(null) // create name check
      .mockResolvedValue(rawRow); // update/remove findOne
    const { database, withTenant } = makeDatabase(happy);
    const service = new DesignationsService(
      prisma as never,
      database as never,
      makeFlags({}),
    );
    await inTenant(() => service.create({ name: 'Developer', level: 1 }));
    await inTenant(() => service.update('desig-1', { level: 2 }));
    await expect(inTenant(() => service.remove('desig-1'))).resolves.toEqual({
      message: 'Deleted',
    });
    expect(prisma.designation.create).toHaveBeenCalledTimes(1);
    expect(prisma.designation.update).toHaveBeenCalledTimes(1);
    expect(prisma.designation.delete).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('master off and cohort mismatch: Prisma; cohort match: Drizzle', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase(happy);
    const masterOff = new DesignationsService(
      prisma as never,
      database as never,
      makeFlags({ DRIZZLE_CLOSURES: 'designations.writes' }),
    );
    await inTenant(() => masterOff.create({ name: 'Developer' }));
    expect(prisma.designation.create).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();

    const cohort = new DesignationsService(
      prisma as never,
      database as never,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'designations.writes',
        DRIZZLE_CLOSURE_DESIGNATIONS_WRITES_TENANTS: OTHER_TENANT_ID,
      }),
    );
    await inTenant(() => cohort.create({ name: 'Developer' }));
    expect(prisma.designation.create).toHaveBeenCalledTimes(2);
    await inTenant(() => cohort.create({ name: 'Developer' }), OTHER_TENANT_ID);
    expect(withTenant).toHaveBeenCalledTimes(1);
    expect(withTenant.mock.calls[0][0]).toBe(OTHER_TENANT_ID);
  });

  it('enabled: create folds name check + INSERT in one write tx, tenant_id=$1', async () => {
    const prisma = makePrisma();
    const { database, calls, options } = makeDatabase(happy);
    const service = new DesignationsService(
      prisma as never,
      database as never,
      writesEnabled(),
    );
    const result = await inTenant(() =>
      service.create({ name: 'Senior Developer', level: 3 }),
    );
    expect(result).toEqual(rawRow);
    expect(options).toEqual([
      { accessMode: 'read-write', operationClass: 'write' },
    ]);
    expect(calls).toHaveLength(2);
    expect(calls[0].text).toContain('WHERE d.tenant_id = $1 AND d.name = $2');
    expect(calls[0].params).toEqual([TENANT_ID, 'Senior Developer']);
    expect(calls[1].text).toContain('INSERT INTO "Designation" AS d');
    expect(calls[1].text).toContain('RETURNING d.tenant_id AS "tenantId"');
    expect(calls[1].params?.[0]).toBe(TENANT_ID);
    expect(calls[1].params?.[1]).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(calls[1].params?.slice(2)).toEqual([
      'Senior Developer',
      'senior-developer',
      3,
    ]);
    expect(prisma.designation.create).not.toHaveBeenCalled();
    expect(prisma.designation.findFirst).not.toHaveBeenCalled();
  });

  it('enabled: duplicate name -> Conflict, no INSERT issued', async () => {
    const { database, calls } = makeDatabase(() => [{ id: 'desig-9' }]);
    const service = new DesignationsService(
      makePrisma() as never,
      database as never,
      writesEnabled(),
    );
    await expect(
      inTenant(() => service.create({ name: 'Developer' })),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(calls).toHaveLength(1);
  });

  it('enabled: slug-collision 23505 -> P2002 -> same Conflict', async () => {
    const { database } = makeDatabase((text) => {
      if (text.startsWith('INSERT')) {
        throw Object.assign(new Error('dup'), { code: '23505' });
      }
      return [];
    });
    const service = new DesignationsService(
      makePrisma() as never,
      database as never,
      writesEnabled(),
    );
    await expect(
      inTenant(() => service.create({ name: 'DEVELOPER' })),
    ).rejects.toThrow('Designation name already exists');
  });

  it('enabled: update re-slugs, binds only provided fields, bumps updatedAt', async () => {
    const { database, calls } = makeDatabase(happy);
    const service = new DesignationsService(
      makePrisma() as never,
      database as never,
      writesEnabled(),
    );
    await inTenant(() => service.update('desig-1', { name: 'Lead Developer' }));
    const update = calls.find((c) => c.text.startsWith('UPDATE'));
    expect(update?.text).toContain('name = $3, slug = $4');
    expect(update?.text).toContain('"updatedAt" = (now() AT TIME ZONE');
    expect(update?.text).toContain('WHERE d.tenant_id = $1 AND d.id = $2');
    expect(update?.params).toEqual([
      TENANT_ID,
      'desig-1',
      'Lead Developer',
      'lead-developer',
    ]);
  });

  it('enabled: update missing/other-tenant id -> NotFound (P2025 mapped)', async () => {
    const { database, calls } = makeDatabase(() => []);
    const service = new DesignationsService(
      makePrisma() as never,
      database as never,
      writesEnabled(),
    );
    await expect(
      inTenant(() => service.update('nope', { level: 1 })),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(calls).toHaveLength(1);
  });

  it('enabled: update name held by another row -> Conflict, no UPDATE', async () => {
    const { database, calls } = makeDatabase((text) =>
      text.includes('d.name') ? [{ id: 'desig-2' }] : [{ id: 'desig-1' }],
    );
    const service = new DesignationsService(
      makePrisma() as never,
      database as never,
      writesEnabled(),
    );
    await expect(
      inTenant(() => service.update('desig-1', { name: 'Manager' })),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(calls.some((c) => c.text.startsWith('UPDATE'))).toBe(false);
  });

  it('enabled: remove with employees -> Conflict, no DELETE; clean remove deletes', async () => {
    const blocked = makeDatabase((text) =>
      text.includes('count(*)') ? [{ count: 2 }] : [{ id: 'desig-1' }],
    );
    const service = new DesignationsService(
      makePrisma() as never,
      blocked.database as never,
      writesEnabled(),
    );
    await expect(inTenant(() => service.remove('desig-1'))).rejects.toThrow(
      'Cannot delete designation assigned to employees',
    );
    expect(blocked.calls.some((c) => c.text.startsWith('DELETE'))).toBe(false);
    expect(
      blocked.calls.find((c) => c.text.includes('count(*)'))?.text,
    ).toContain('e.tenant_id = $1 AND e."designationId" = $2');

    const clean = makeDatabase(happy);
    const service2 = new DesignationsService(
      makePrisma() as never,
      clean.database as never,
      writesEnabled(),
    );
    await expect(inTenant(() => service2.remove('desig-1'))).resolves.toEqual({
      message: 'Deleted',
    });
    const del = clean.calls.find((c) => c.text.startsWith('DELETE'));
    expect(del?.params).toEqual([TENANT_ID, 'desig-1']);
  });

  it('enabled but DatabaseService unwired: throws, no Prisma fallback', async () => {
    const prisma = makePrisma();
    const service = new DesignationsService(
      prisma as never,
      undefined,
      writesEnabled(),
    );
    await expect(
      inTenant(() => service.create({ name: 'Developer' })),
    ).rejects.toThrow('designations.writes');
    expect(prisma.designation.create).not.toHaveBeenCalled();
  });

  it('enabled: Drizzle error surfaces, never falls back to Prisma', async () => {
    const prisma = makePrisma();
    const { database } = makeDatabase(() => {
      throw new Error('boom');
    });
    const service = new DesignationsService(
      prisma as never,
      database as never,
      writesEnabled(),
    );
    await expect(
      inTenant(() => service.create({ name: 'Developer' })),
    ).rejects.toThrow('boom');
    expect(prisma.designation.create).not.toHaveBeenCalled();
  });
});
