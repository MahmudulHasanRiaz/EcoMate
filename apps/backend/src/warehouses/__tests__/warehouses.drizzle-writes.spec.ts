import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { WarehousesService } from '../warehouses.service';

/**
 * Dual-path write tests (packet18a, 'warehouses.writes').
 * Warehouse/bin-create/zone/rack/shelf CRUD; updateBinLocation +
 * deleteBinLocation PINNED on Prisma (stock-adjacent, asserted
 * with the writes flag ON). Real flags + injected registry;
 * fakes else. Golden embedded PG proof: packet18a (DEC-22).
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const REGISTRY = {
  'warehouses.reads': { owner: 'drizzle-migration', description: 't', expiry: 't' },
  'warehouses.bin-manage': { owner: 'drizzle-migration', description: 'x', expiry: 'y' },
  'warehouses.writes': { owner: 'drizzle-migration', description: 't', expiry: 't' },
};
const dates = {
  createdAt: new Date('2026-12-01T10:00:00.000Z'),
  updatedAt: new Date('2026-12-02T11:30:00.000Z'),
};
const warehouseRow = {
  tenantId: TENANT_ID, id: 'wh-1', name: 'Main Store', slug: 'main-store',
  type: 'main', address: null, city: null, country: 'Bangladesh',
  phone: null, email: null, logoUrl: null, hours: null, isActive: true,
  ...dates,
};
const binRow = {
  tenantId: TENANT_ID, id: 'bin-1', warehouseId: 'wh-1', code: 'A1',
  zoneId: null, rackId: null, shelfId: null, isActive: true,
  createdAt: dates.createdAt,
};
const zoneRow = {
  tenantId: TENANT_ID, id: 'zone-1', warehouseId: 'wh-1', name: 'Zone A',
  isActive: true, ...dates,
};
const rackRow = {
  tenantId: TENANT_ID, id: 'rack-1', zoneId: 'zone-1', name: 'Rack 1',
  isActive: true, ...dates,
};
const shelfRow = {
  tenantId: TENANT_ID, id: 'shelf-1', rackId: 'rack-1', name: 'Shelf 1',
  isActive: true, ...dates,
};
function makeFlags(env: Record<string, string>) {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv, registry: REGISTRY as never,
    auditLog: () => {}, warnLog: () => {},
  });
}
const enabled = () => makeFlags({
  DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: 'warehouses.writes',
});
type Handler = (text: string, params?: unknown[]) => Record<string, unknown>[];
function makeDatabase(handler: Handler) {
  const calls: Array<{ text: string; params?: unknown[] }> = [];
  const options: unknown[] = [];
  const query = jest.fn(async (text: string, params?: unknown[]) => {
    calls.push({ text, params });
    return handler(text, params);
  });
  const withTenant = jest.fn(async (_t: string, fn: never, opts?: unknown) => {
    options.push(opts);
    return (fn as (tx: { query: typeof query }) => Promise<unknown>)({ query });
  });
  const readTenantPipelined = jest.fn(async () => []);
  return { database: { withTenant, readTenantPipelined }, withTenant, readTenantPipelined, calls, options };
}
function makePrisma() {
  const delegate = (row: unknown) => ({
    findFirst: jest.fn().mockResolvedValue(null),
    create: jest.fn().mockResolvedValue(row),
    update: jest.fn().mockResolvedValue(row),
    delete: jest.fn().mockResolvedValue(row),
  });
  return {
    warehouse: delegate(warehouseRow),
    binLocation: delegate(binRow),
    zone: delegate(zoneRow),
    rack: delegate(rackRow),
    shelf: delegate(shelfRow),
  };
}
const makeService = (prisma: unknown, database: unknown, flags: ClosureFlagsService) =>
  new WarehousesService(prisma as never, database as never, flags);
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);
const rowFor = (text: string) =>
  text.includes('"BinLocation"') && !text.includes('count(*)')
    ? binRow
    : text.includes('"Shelf"')
      ? shelfRow
      : text.includes('"Rack"')
        ? rackRow
        : text.includes('"Zone"')
          ? zoneRow
          : warehouseRow;
/** dup checks empty; counts 0; existence + writes return table row. */
const happy: Handler = (text) =>
  text.includes('count(*)')
    ? [{ total: '0' }]
    : text.startsWith('SELECT') && /slug =|b\.code =|name = \$3/.test(text)
      ? []
      : [rowFor(text)];

describe('WarehousesService writes closure', () => {
  it('default off: warehouse + zone create stay Prisma, db untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase(happy);
    const svc = makeService(prisma, database, makeFlags({}));
    await inTenant(() => svc.create({ name: 'Main Store' }));
    await inTenant(() => svc.createZone('wh-1', { name: 'Zone A' }));
    expect(prisma.warehouse.create).toHaveBeenCalledTimes(1);
    expect(prisma.zone.create).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled warehouse create/update/remove: AS w, defaults, tenant $1', async () => {
    const prisma = makePrisma();
    const { database, calls, options } = makeDatabase(happy);
    const svc = makeService(prisma, database, enabled());
    await inTenant(() => svc.create({ name: 'Main Store' }));
    await inTenant(() => svc.update('wh-1', { city: 'Dhaka' }));
    await inTenant(() => svc.remove('wh-1'));
    expect(options[0]).toEqual({ accessMode: 'read-write', operationClass: 'write' });
    const insert = calls.find((c) => c.text.startsWith('INSERT'));
    expect(insert?.text).toContain('INSERT INTO "Warehouse" AS w');
    expect(insert?.params?.[0]).toBe(TENANT_ID);
    expect(insert?.params?.[3]).toBe('main-store');
    expect(insert?.params?.[4]).toBe('main');
    expect(insert?.params?.[7]).toBe('Bangladesh');
    expect(calls.some((c) => c.text.startsWith('DELETE FROM "Warehouse" AS w'))).toBe(true);
    expect(prisma.warehouse.create).not.toHaveBeenCalled();
  });

  it('enabled warehouse: slug dup Conflict; missing update/remove NotFound; FK remove BadRequest', async () => {
    const dup = makeDatabase((text) =>
      text.includes('slug =') ? [{ id: 'wh-9' }] : [warehouseRow],
    );
    const svc = makeService(makePrisma(), dup.database, enabled());
    await expect(inTenant(() => svc.create({ name: 'Main Store' }))).rejects.toBeInstanceOf(
      ConflictException,
    );
    const missing = makeDatabase(() => []);
    const svc2 = makeService(makePrisma(), missing.database, enabled());
    await expect(inTenant(() => svc2.update('nope', { city: 'x' }))).rejects.toBeInstanceOf(
      NotFoundException,
    );
    await expect(inTenant(() => svc2.remove('nope'))).rejects.toBeInstanceOf(
      NotFoundException,
    );
    const fk = makeDatabase((text) => {
      if (text.startsWith('DELETE'))
        throw Object.assign(new Error('x'), { code: '23503' });
      return [warehouseRow];
    });
    const svc3 = makeService(makePrisma(), fk.database, enabled());
    await expect(inTenant(() => svc3.remove('wh-1'))).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('enabled bin create: dup + hierarchy-requires Conflicts; happy INSERT AS b', async () => {
    const { database, calls } = makeDatabase(happy);
    const svc = makeService(makePrisma(), database, enabled());
    await inTenant(() => svc.createBinLocation('wh-1', { code: 'A1' }));
    expect(calls.some((c) => c.text.startsWith('INSERT INTO "BinLocation" AS b'))).toBe(true);
    await expect(
      inTenant(() => svc.createBinLocation('wh-1', { code: 'A2', shelfId: 'shelf-1' })),
    ).rejects.toThrow('shelfId requires rackId');
    const dup = makeDatabase((text) =>
      text.includes('b.code =') ? [{ id: 'bin-9' }] : [binRow],
    );
    const svc2 = makeService(makePrisma(), dup.database, enabled());
    await expect(
      inTenant(() => svc2.createBinLocation('wh-1', { code: 'A1' })),
    ).rejects.toThrow('Bin code already exists in this warehouse');
  });

  it('enabled zone/rack/shelf create+update+delete happy; delete guard Conflict', async () => {
    const prisma = makePrisma();
    const { database, calls } = makeDatabase(happy);
    const svc = makeService(prisma, database, enabled());
    await inTenant(() => svc.createZone('wh-1', { name: 'Zone A' }));
    await inTenant(() => svc.updateZone('zone-1', { name: 'Zone B' }));
    await inTenant(() => svc.deleteZone('zone-1'));
    await inTenant(() => svc.createRack({ zoneId: 'zone-1', name: 'Rack 1' }));
    await inTenant(() => svc.updateRack('rack-1', { isActive: false }));
    await inTenant(() => svc.deleteRack('rack-1'));
    await inTenant(() => svc.createShelf({ rackId: 'rack-1', name: 'Shelf 1' }));
    await inTenant(() => svc.updateShelf('shelf-1', { isActive: false }));
    await inTenant(() => svc.deleteShelf('shelf-1'));
    for (const table of ['"Zone" AS z', '"Rack" AS r', '"Shelf" AS sh']) {
      expect(calls.some((c) => c.text.includes(`INSERT INTO ${table}`))).toBe(true);
      expect(calls.some((c) => c.text.includes(`DELETE FROM ${table}`))).toBe(true);
    }
    expect(prisma.zone.create).not.toHaveBeenCalled();
    const guarded = makeDatabase((text) =>
      text.includes('count(*)') ? [{ total: '1' }] : [zoneRow],
    );
    const svc2 = makeService(makePrisma(), guarded.database, enabled());
    await expect(inTenant(() => svc2.deleteZone('zone-1'))).rejects.toThrow(
      'Cannot delete zone with existing racks',
    );
  });

  it('PINNED: updateBinLocation + deleteBinLocation stay Prisma with writes ON', async () => {
    const prisma = makePrisma();
    prisma.binLocation.findFirst
      .mockResolvedValueOnce({ ...binRow })
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        ...binRow, physicalInventories: [], reservationAllocations: [],
        products: [], variants: [],
      });
    const { database, withTenant } = makeDatabase(happy);
    const svc = makeService(prisma, database, enabled());
    await inTenant(() => svc.updateBinLocation('bin-1', { code: 'A2' }));
    await inTenant(() => svc.deleteBinLocation('bin-1'));
    expect(prisma.binLocation.update).toHaveBeenCalledTimes(1);
    expect(prisma.binLocation.delete).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });
});
