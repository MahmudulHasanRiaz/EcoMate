import { ConflictException, NotFoundException } from '@nestjs/common';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { CustomersService } from '../customers.service';
import { CustomerAddressService } from '../customer-address.service';
import { CustomerLinkingService } from '../customer-linking.service';

/**
 * Dual-path write tests (packet18c, 'customers.writes'). Real
 * flags + injected registry; fakes for Prisma/central/db.
 * PII values are synthetic fixtures. Golden: packet18c (DEC-22).
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const REGISTRY = {
  'customers.reads': { owner: 'drizzle-migration', description: 't', expiry: 't' },
  'customers.writes': { owner: 'drizzle-migration', description: 't', expiry: 't' },
};
const addressRow = {
  tenantId: TENANT_ID, id: 'addr-1', customerProfileId: 'cust-1',
  type: 'SHIPPING', label: null, isDefault: true, fullName: 'Test Person',
  phone: '+8801700000000', addressLine: 'House 1', area: null, thana: null,
  district: 'Dhaka', division: null, postalCode: null, country: 'Bangladesh',
  normalizedHash: 'hash', sourceOrderId: null,
  createdAt: new Date('2026-12-01T10:00:00Z'),
  updatedAt: new Date('2026-12-01T10:00:00Z'),
};
function makeFlags(env: Record<string, string>) {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv, registry: REGISTRY as never,
    auditLog: () => {}, warnLog: () => {},
  });
}
const enabled = () => makeFlags({
  DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: 'customers.writes',
});
type Handler = (text: string, params?: unknown[]) => Record<string, unknown>[];
function makeDatabase(handler: Handler) {
  const calls: Array<{ text: string; params?: unknown[] }> = [];
  const options: unknown[] = [];
  const query = jest.fn(async (text: string, params?: unknown[]) => {
    calls.push({ text, params }); return handler(text, params);
  });
  const withTenant = jest.fn(async (_t: string, fn: never, opts?: unknown) => {
    options.push(opts);
    return (fn as (tx: { query: typeof query }) => Promise<unknown>)({ query });
  });
  return { database: { withTenant }, withTenant, calls, options };
}
function makePrisma() {
  return {
    userProfile: {
      findFirst: jest.fn().mockResolvedValue({ id: 'cust-1', betterAuthUserId: null }),
      update: jest.fn().mockResolvedValue({}),
    },
    customerPhone: {
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue({}),
    },
    customerAddress: {
      findFirst: jest.fn().mockResolvedValue(addressRow),
      update: jest.fn().mockResolvedValue(addressRow),
      delete: jest.fn().mockResolvedValue(addressRow),
    },
    customerProfile: {
      findFirst: jest.fn().mockResolvedValue({ id: 'cust-1', betterAuthUserId: null }),
      update: jest.fn().mockResolvedValue({}),
    },
    $transaction: jest.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        customerAddress: {
          findFirst: jest.fn().mockResolvedValue({ customerProfileId: 'cust-1', type: 'SHIPPING' }),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
          update: jest.fn().mockResolvedValue(addressRow),
        },
      })),
  };
}
const config = { get: jest.fn().mockReturnValue('https://example.com') };
const central = (role: string | null = null) => ({
  resolveTenantIdForOrg: jest.fn().mockReturnValue('org-1'),
  getMemberRoleInternal: jest.fn().mockResolvedValue(role),
  getCentralUserByEmail: jest.fn().mockResolvedValue({ id: 'ba-1' }),
});
const inTenant = <T,>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);

describe('customers.writes closure', () => {
  it('default off: block/linkPhones/address/linking stay Prisma, db untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase(() => []);
    const svc = new CustomersService(prisma as never, config as never,
      central() as never, database as never, makeFlags({}));
    const addr = new CustomerAddressService(prisma as never,
      database as never, makeFlags({}));
    const linking = new CustomerLinkingService(prisma as never,
      central() as never, database as never, makeFlags({}));
    await inTenant(async () => {
      await svc.blockPhone('cust-1');
      await svc.linkPhones('cust-1', ['01700000000']);
      await addr.setDefault('addr-1');
      await linking.linkByPhone('ba-1', '+8801700000000');
    });
    expect(prisma.userProfile.update).toHaveBeenCalledTimes(1);
    expect(prisma.customerPhone.create).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled block/unblock: user leg + status UPDATE AS u, tenant bound first', async () => {
    const prisma = makePrisma();
    const { database, calls, options } = makeDatabase((text) =>
      text.startsWith('SELECT') ? [{ id: 'cust-1', betterAuthUserId: null }]
        : [{ id: 'cust-1' }]);
    const svc = new CustomersService(prisma as never, config as never,
      central() as never, database as never, enabled());
    await inTenant(() => svc.blockPhone('cust-1'));
    await inTenant(() => svc.unblockPhone('cust-1'));
    const updates = calls.filter((c) => c.text.startsWith('UPDATE'));
    expect(updates[0].text).toContain('UPDATE "User" AS u');
    expect(updates[0].params).toEqual([TENANT_ID, 'cust-1', 'suspended']);
    expect(updates[1].params).toEqual([TENANT_ID, 'cust-1', 'active']);
    expect(options).toContainEqual({ accessMode: 'read-write', operationClass: 'write' });
    expect(prisma.userProfile.update).not.toHaveBeenCalled();
  });

  it('enabled block: org member / missing -> 404, no UPDATE', async () => {
    const staff = makeDatabase(() => [{ id: 'cust-1', betterAuthUserId: 'ba-9' }]);
    const svc = new CustomersService(makePrisma() as never, config as never,
      central('admin') as never, staff.database as never, enabled());
    await expect(inTenant(() => svc.blockPhone('cust-1')))
      .rejects.toBeInstanceOf(NotFoundException);
    expect(staff.calls.some((c) => c.text.startsWith('UPDATE'))).toBe(false);
    const missing = makeDatabase(() => []);
    const svc2 = new CustomersService(makePrisma() as never, config as never,
      central() as never, missing.database as never, enabled());
    await expect(inTenant(() => svc2.blockPhone('nope')))
      .rejects.toThrow('Customer not found');
  });

  it('enabled linkPhones: insert + idempotent + conflict; caller tx pins Prisma', async () => {
    const prisma = makePrisma();
    const { database, calls } = makeDatabase((text, params) =>
      text.startsWith('SELECT')
        ? (params?.[1] === '+8801800000000'
            ? [{ customerProfileId: 'cust-1' }] : [])
        : [{ id: 'phone-1' }]);
    const svc = new CustomersService(prisma as never, config as never,
      central() as never, database as never, enabled());
    await expect(inTenant(() =>
      svc.linkPhones('cust-1', ['01700000000', '01800000000'])))
      .resolves.toEqual(['+8801700000000', '+8801800000000']);
    const insert = calls.find((c) => c.text.startsWith('INSERT'));
    expect(insert?.text).toContain('INSERT INTO "CustomerPhone" AS cp');
    expect(insert?.params?.[0]).toBe(TENANT_ID);
    expect(insert?.params?.[2]).toBe('cust-1');

    const conflict = makeDatabase(() => [{ customerProfileId: 'other' }]);
    const svc2 = new CustomersService(prisma as never, config as never,
      central() as never, conflict.database as never, enabled());
    await expect(inTenant(() => svc2.linkPhones('cust-1', ['01700000000'])))
      .rejects.toBeInstanceOf(ConflictException);

    // Caller Prisma tx: pinned even with the closure enabled.
    const tx = { customerPhone: prisma.customerPhone };
    await inTenant(() => svc.linkPhones('cust-1', ['01900000000'], 'secondary', tx));
    expect(prisma.customerPhone.create).toHaveBeenCalled();
  });

  it('enabled address setDefault/update/remove; missing remove -> P2025', async () => {
    const prisma = makePrisma();
    const { database, calls } = makeDatabase((text) =>
      text.includes('SELECT a."customerProfileId"')
        ? [{ customerProfileId: 'cust-1', type: 'SHIPPING' }]
        : [addressRow]);
    const addr = new CustomerAddressService(prisma as never,
      database as never, enabled());
    await expect(inTenant(() => addr.setDefault('addr-1')))
      .resolves.toMatchObject({ id: 'addr-1', isDefault: true });
    const clear = calls.find((c) => c.text.includes('"isDefault" = $4'));
    expect(clear?.params).toEqual([TENANT_ID, 'cust-1', 'SHIPPING', false]);
    await inTenant(() => addr.update('addr-1', { label: 'Home' }));
    const upd = calls.filter((c) => c.text.startsWith('UPDATE')).pop();
    expect(upd?.text).toContain('label = $3');
    expect(upd?.text).toContain('"normalizedHash"');
    await expect(inTenant(() => addr.remove('addr-1')))
      .resolves.toMatchObject({ id: 'addr-1' });
    expect(prisma.customerAddress.delete).not.toHaveBeenCalled();

    const missing = makeDatabase(() => []);
    const addr2 = new CustomerAddressService(prisma as never,
      missing.database as never, enabled());
    await expect(inTenant(() => addr2.setDefault('nope'))).resolves.toBeNull();
    await expect(inTenant(() => addr2.update('nope', {}))).resolves.toBeNull();
    await expect(inTenant(() => addr2.remove('nope')))
      .rejects.toMatchObject({ code: 'P2025' });
  });

  it('enabled linking: central lookup first, then profile stamp tx', async () => {
    const prisma = makePrisma();
    const cent = central();
    const { database, calls } = makeDatabase((text) =>
      text.startsWith('SELECT') ? [{ betterAuthUserId: null }] : [{ id: 'cust-1' }]);
    const linking = new CustomerLinkingService(prisma as never,
      cent as never, database as never, enabled());
    await inTenant(() => linking.linkByEmail('cust-1', 'a@example.com'));
    expect(cent.getCentralUserByEmail).toHaveBeenCalledWith('a@example.com');
    const upd = calls.find((c) => c.text.startsWith('UPDATE'));
    expect(upd?.params).toEqual([TENANT_ID, 'cust-1', 'ba-1']);
    expect(prisma.customerProfile.update).not.toHaveBeenCalled();

    const byPhone = makeDatabase((text) =>
      text.startsWith('SELECT') ? [{ id: 'cust-1' }] : [{ id: 'cust-1' }]);
    const linking2 = new CustomerLinkingService(prisma as never,
      central() as never, byPhone.database as never, enabled());
    await inTenant(() => linking2.linkByPhone('ba-2', '+8801700000000'));
    expect(byPhone.calls[0].text).toContain('"betterAuthUserId" IS NULL');
    expect(byPhone.calls[0].params).toEqual([TENANT_ID, '+8801700000000']);
  });
});
