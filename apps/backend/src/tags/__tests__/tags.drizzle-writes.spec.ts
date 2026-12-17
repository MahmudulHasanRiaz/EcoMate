import { ConflictException, NotFoundException } from '@nestjs/common';
import { TagsService } from '../tags.service';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';

/** Packet16-I 'tags.writes': flag selection + SQL shape (fakes; golden = real-DB proof). */
const TENANT = '11111111-2222-4333-8444-555555555555';
const rawRow = {
  tenantId: TENANT, id: 'tag-1', name: 'Cotton', slug: 'cotton',
  productCount: 0, createdAt: new Date(), updatedAt: new Date(),
};

function makePrisma() {
  return {
    tag: {
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue({ id: 'prisma' }),
      update: jest.fn().mockResolvedValue({ id: 'prisma' }),
      delete: jest.fn().mockResolvedValue({}),
      deleteMany: jest.fn().mockResolvedValue({ count: 2 }),
    },
    $transaction: jest.fn(),
  } as any;
}
function makeDb(queue: Record<string, unknown>[][]) {
  const calls: { sql: string; params?: unknown[] }[] = [];
  const query = jest.fn(async (sql: string, params?: unknown[]) => {
    calls.push({ sql, params });
    return queue.length ? queue.shift() : [];
  });
  const withTenant = jest.fn(async (_t: string, fn: any, _o?: unknown) =>
    fn({ query }));
  return { database: { withTenant } as any, withTenant, calls };
}
const REG = {
  'tags.writes': { owner: 'drizzle-migration', description: 'x', expiry: 'y' },
} as any;
const flagsOn = () => new ClosureFlagsService({
  env: { DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: 'tags.writes' } as any,
  registry: REG, auditLog: () => {}, warnLog: () => {},
});
const flagsOff = () => new ClosureFlagsService({
  env: {} as any, registry: REG, auditLog: () => {}, warnLog: () => {},
});
const inTenant = <T,>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT, slug: 't' }, fn);

describe('tags.writes selection', () => {
  it('flag off: writes stay Prisma, db untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDb([]);
    const svc = new TagsService(prisma, database, flagsOff());
    await inTenant(async () => {
      await svc.create({ name: 'Cotton', slug: 'cotton' });
      expect(await svc.bulkDelete(['a'])).toEqual({ message: '2 tags deleted' });
    });
    expect(withTenant).not.toHaveBeenCalled();
    expect(prisma.tag.create).toHaveBeenCalled();
  });

  it('flag on create: AS alias insert, tenant $1, rw tx; slug exists -> Conflict', async () => {
    const prisma = makePrisma();
    const ok = makeDb([[], [rawRow]]);
    const svc = new TagsService(prisma, ok.database, flagsOn());
    const out: any = await inTenant(() => svc.create({ name: 'Cotton', slug: 'cotton' }));
    expect(out).toMatchObject({ id: 'tag-1', slug: 'cotton', productCount: 0 });
    expect(ok.withTenant).toHaveBeenCalledWith(TENANT, expect.any(Function),
      { accessMode: 'read-write', operationClass: 'write' });
    expect(ok.calls[1].sql).toContain('INSERT INTO "Tag" AS t');
    expect(ok.calls[1].params?.[0]).toBe(TENANT);
    expect(prisma.tag.create).not.toHaveBeenCalled();

    const dup = makeDb([[{ id: 'tag-9' }]]);
    const svc2 = new TagsService(makePrisma(), dup.database, flagsOn());
    await expect(inTenant(() => svc2.create({ name: 'X', slug: 'cotton' })))
      .rejects.toBeInstanceOf(ConflictException);
  });

  it('flag on update/remove: missing -> NotFound (P2025), slug clash -> Conflict', async () => {
    const missing = makeDb([[], []]);
    const svc = new TagsService(makePrisma(), missing.database, flagsOn());
    await inTenant(async () => {
      await expect(svc.update('nope', { name: 'X' }))
        .rejects.toBeInstanceOf(NotFoundException);
      await expect(svc.remove('nope')).rejects.toBeInstanceOf(NotFoundException);
    });
    const clash = makeDb([[{ id: 'tag-1' }], [{ id: 'tag-2' }]]);
    const svc2 = new TagsService(makePrisma(), clash.database, flagsOn());
    await expect(inTenant(() => svc2.update('tag-1', { slug: 'taken' })))
      .rejects.toBeInstanceOf(ConflictException);
  });

  it('flag on merge: one tx copy+increment+delete; missing sides named', async () => {
    const prisma = makePrisma();
    const { database, withTenant, calls } = makeDb([
      [{ id: 'keep' }, { id: 'gone' }], [{ productId: 'p1' }], [], [],
    ]);
    const svc = new TagsService(prisma, database, flagsOn());
    expect(await inTenant(() => svc.merge('keep', 'gone')))
      .toEqual({ message: 'Tags merged' });
    expect(withTenant).toHaveBeenCalledTimes(1);
    expect(calls[1].sql).toContain('INSERT INTO "ProductTag" AS pt');
    expect(calls[1].sql).toContain('NOT EXISTS');
    expect(calls[2].sql).toContain('"productCount" = "productCount" + $3');
    expect(calls[3].sql).toContain('DELETE FROM "Tag"');
    expect(prisma.$transaction).not.toHaveBeenCalled();

    const noKeep = makeDb([[{ id: 'gone' }]]);
    const svc2 = new TagsService(makePrisma(), noKeep.database, flagsOn());
    await expect(inTenant(() => svc2.merge('keep', 'gone')))
      .rejects.toThrow('Keep tag not found');
    const noRemove = makeDb([[{ id: 'keep' }]]);
    const svc3 = new TagsService(makePrisma(), noRemove.database, flagsOn());
    await expect(inTenant(() => svc3.merge('keep', 'gone')))
      .rejects.toThrow('Remove tag not found');
  });

  it('enabled but db unwired throws', async () => {
    const svc = new TagsService(makePrisma(), undefined, flagsOn());
    await expect(inTenant(() => svc.bulkDelete(['a'])))
      .rejects.toThrow('tags.writes');
  });
});
