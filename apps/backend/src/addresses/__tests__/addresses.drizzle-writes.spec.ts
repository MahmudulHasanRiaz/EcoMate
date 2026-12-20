import { NotFoundException } from '@nestjs/common';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { AddressesService } from '../addresses.service';

/** Dual-path writes (packet17-F, 'addresses.writes'). PII values
 * are bound parameters only; assertions never print them. */
const addrRow = {
  tenantId: 'x',
  id: 'ad-1',
  userId: 'user-1',
  label: 'Home',
  fullName: 'A B',
  phoneNumber: '01',
  street: 's',
  city: 'Dhaka',
  state: null,
  zipCode: null,
  country: 'Bangladesh',
  isDefault: true,
  createdAt: new Date(),
  updatedAt: new Date(),
  customerProfileId: null,
};
function makePrisma() {
  return {
    address: {
      count: jest.fn().mockResolvedValue(0),
      updateMany: jest.fn(),
      create: jest.fn().mockResolvedValue(addrRow),
      findFirst: jest.fn().mockResolvedValue(addrRow),
      update: jest.fn().mockResolvedValue(addrRow),
      delete: jest.fn(),
    },
  };
}
const dto = {
  label: 'Home',
  fullName: 'A B',
  phoneNumber: '01',
  street: 's',
  city: 'Dhaka',
};

const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const OTHER_TENANT_ID = '99999999-8888-4777-a666-555555555555';
function makeFlags(closure: string, env: Record<string, string>) {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: {
      [closure]: {
        owner: 'drizzle-migration',
        description: 'test',
        expiry: 'test',
      },
    },
    auditLog: () => {},
    warnLog: () => {},
  });
}
const enabled = (closure: string) =>
  makeFlags(closure, {
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: closure,
  });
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
      _t: string,
      fn: (tx: { query: typeof query }) => Promise<unknown>,
      opts?: unknown,
    ) => {
      options.push(opts);
      return fn({ query });
    },
  );
  return { database: { withTenant }, withTenant, calls, options };
}
function inTenant<T>(fn: () => Promise<T>, tenantId = TENANT_ID): Promise<T> {
  return runWithTenant({ tenantId, slug: 'test' }, fn);
}
const WRITE_OPTS = { accessMode: 'read-write', operationClass: 'write' };

describe('addresses.writes selection', () => {
  it('default off: create stays Prisma', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase(() => []);
    const svc = new AddressesService(
      prisma as never,
      database as never,
      makeFlags('addresses.writes', {}),
    );
    await inTenant(() => svc.create('user-1', dto));
    expect(prisma.address.create).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });
  it('enabled: first address defaults, INSERT tenant_id=$1 write opts', async () => {
    const { database, calls, options } = makeDatabase((t) =>
      t.includes('count(*)')
        ? [{ count: 0 }]
        : t.startsWith('INSERT')
          ? [{ ...addrRow, tenantId: TENANT_ID }]
          : [],
    );
    const svc = new AddressesService(
      makePrisma() as never,
      database as never,
      enabled('addresses.writes'),
    );
    const row = await inTenant(() => svc.create('user-1', dto));
    expect(row.isDefault).toBe(true);
    expect(options).toEqual([WRITE_OPTS]);
    expect(calls.every((c) => c.params?.[0] === TENANT_ID)).toBe(true);
  });
  it('enabled: cross-user update/remove/setDefault 404', async () => {
    const { database } = makeDatabase(() => []);
    const svc = new AddressesService(
      makePrisma() as never,
      database as never,
      enabled('addresses.writes'),
    );
    await expect(
      inTenant(() => svc.update('user-2', 'ad-1', { city: 'X' })),
    ).rejects.toThrow(NotFoundException);
    await expect(inTenant(() => svc.remove('user-2', 'ad-1'))).rejects.toThrow(
      NotFoundException,
    );
    await expect(
      inTenant(() => svc.setDefault('user-2', 'ad-1')),
    ).rejects.toThrow(NotFoundException);
  });
});
