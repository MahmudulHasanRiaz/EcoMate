import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { AttributesService } from '../attributes.service';

/**
 * Dual-path write tests (packet17-D, 'attributes.writes'). Real
 * flags + injected registry; fakes for Prisma/db. Golden: packet17d.
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const REGISTRY = {
  'attributes.reads': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
  'attributes.writes': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
  // packet63-B: known but never enabled here — the addValue
  // Prisma leg's existence gates stay Prisma.
  'attributes.add-value-existence': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
  // packet64-B: known but never enabled here — the create
  // Prisma leg's name-existence gate stays Prisma.
  'attributes.create-name-existence': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
  // packet65-B: known but never enabled here — the update/
  // updateValue Prisma legs' existence gates stay Prisma.
  'attributes.update-existence': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
};
const attrRow = {
  tenantId: TENANT_ID,
  id: 'attr-1',
  name: 'Color',
  swatchFit: null,
  createdAt: new Date('2026-12-01T10:00:00.000Z'),
};
const valueRow = {
  tenantId: TENANT_ID,
  id: 'val-1',
  value: 'Red',
  hexCode: '#EF4444',
  image: null,
  attributeId: 'attr-1',
  sortOrder: 0,
};
function makeFlags(env: Record<string, string>) {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
}
const enabled = () =>
  makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: 'attributes.writes',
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
  return {
    attribute: {
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue({ ...attrRow, values: [] }),
      update: jest.fn().mockResolvedValue(attrRow),
      delete: jest.fn().mockResolvedValue(attrRow),
    },
    attributeValue: {
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue(valueRow),
      update: jest.fn().mockResolvedValue(valueRow),
      delete: jest.fn().mockResolvedValue(valueRow),
    },
  };
}
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);
/**
 * Happy handler: name/value pre-checks empty, existence hits,
 * attribute INSERT returns attrRow, value INSERT echoes ids from
 * params (multi-row create: ids at params[2], params[6], ...).
 */
const happy: Handler = (text, params) => {
  if (text.startsWith('INSERT INTO "AttributeValue"')) {
    if (params && params.length > 7) {
      const rows = [];
      for (let i = 2; i < params.length; i += 4) {
        rows.push({
          ...valueRow,
          id: params[i],
          value: params[i + 1],
          hexCode: params[i + 2],
          sortOrder: params[i + 3],
        });
      }
      return rows;
    }
    return [valueRow];
  }
  if (text.startsWith('INSERT INTO "Attribute"')) return [attrRow];
  if (text.includes('av.value =')) return [];
  if (text.startsWith('SELECT a.id FROM') && text.includes('a.name')) return [];
  if (text.startsWith('SELECT')) {
    return text.includes('"AttributeValue"') ? [valueRow] : [attrRow];
  }
  if (text.includes('"AttributeValue"')) return [valueRow];
  return [attrRow];
};

describe('AttributesService writes closure', () => {
  it('default off: all writes stay Prisma, db untouched', async () => {
    const prisma = makePrisma();
    prisma.attribute.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValue(attrRow);
    prisma.attributeValue.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValue(valueRow);
    const { database, withTenant } = makeDatabase(happy);
    const svc = new AttributesService(
      prisma as never,
      database as never,
      makeFlags({}),
    );
    await inTenant(() => svc.create({ name: 'Color' }));
    await inTenant(() => svc.update('attr-1', { name: 'Colour' }));
    await inTenant(() => svc.addValue('attr-1', { value: 'Red' }));
    await inTenant(() => svc.updateValue('val-1', { hexCode: '#f00' }));
    await inTenant(() => svc.removeValue('val-1'));
    await inTenant(() => svc.remove('attr-1'));
    expect(prisma.attribute.create).toHaveBeenCalledTimes(1);
    expect(prisma.attributeValue.delete).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled create: dedupe + hex resolve, attr+values one tx, input order', async () => {
    const prisma = makePrisma();
    const { database, calls, options } = makeDatabase(happy);
    const svc = new AttributesService(
      prisma as never,
      database as never,
      enabled(),
    );
    const result = await inTenant(() =>
      svc.create({
        name: 'Color',
        values: [
          { value: 'Red' },
          { value: 'Blue', sortOrder: 2 },
          { value: 'Red' },
        ],
      }),
    );
    expect(options).toEqual([
      { accessMode: 'read-write', operationClass: 'write' },
    ]);
    expect(result.values.map((v) => v.value)).toEqual(['Red', 'Blue']);
    expect(result.values[0].hexCode).toBe('#EF4444');
    const inserts = calls.filter((c) => c.text.startsWith('INSERT'));
    expect(inserts[0].text).toContain('INSERT INTO "Attribute" AS a');
    expect(inserts[1].text).toContain('INSERT INTO "AttributeValue" AS av');
    expect(inserts[1].params?.[0]).toBe(TENANT_ID);
    expect(prisma.attribute.create).not.toHaveBeenCalled();
  });

  it('enabled create duplicate name -> Conflict; 23505 race -> Conflict via P2002', async () => {
    const dup = makeDatabase(() => [{ id: 'attr-9' }]);
    const svc = new AttributesService(
      makePrisma() as never,
      dup.database as never,
      enabled(),
    );
    await expect(
      inTenant(() => svc.create({ name: 'Color' })),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(dup.calls).toHaveLength(1);
    const race = makeDatabase((text) => {
      if (text.startsWith('INSERT'))
        throw Object.assign(new Error('x'), { code: '23505' });
      return [];
    });
    const svc2 = new AttributesService(
      makePrisma() as never,
      race.database as never,
      enabled(),
    );
    await expect(
      inTenant(() => svc2.create({ name: 'Color' })),
    ).rejects.toThrow('Attribute already exists');
  });

  it('enabled update: 404 before swatchFit 400 (Prisma error order); empty update no SET', async () => {
    const missing = makeDatabase(() => []);
    const svc = new AttributesService(
      makePrisma() as never,
      missing.database as never,
      enabled(),
    );
    await expect(
      inTenant(() => svc.update('nope', { swatchFit: 'bogus' })),
    ).rejects.toBeInstanceOf(NotFoundException);
    const { database, calls } = makeDatabase(happy);
    const svc2 = new AttributesService(
      makePrisma() as never,
      database as never,
      enabled(),
    );
    await expect(
      inTenant(() => svc2.update('attr-1', { swatchFit: 'bogus' })),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(inTenant(() => svc2.update('attr-1', {}))).resolves.toEqual(
      attrRow,
    );
    expect(calls.some((c) => c.text.startsWith('UPDATE'))).toBe(false);
  });

  it('enabled addValue/updateValue/removeValue/remove + P2025 raw parity', async () => {
    const { database, calls } = makeDatabase(happy);
    const svc = new AttributesService(
      makePrisma() as never,
      database as never,
      enabled(),
    );
    await expect(
      inTenant(() => svc.addValue('attr-1', { value: 'Red' })),
    ).resolves.toEqual(valueRow);
    await expect(
      inTenant(() => svc.updateValue('val-1', { image: '' })),
    ).resolves.toEqual(valueRow);
    const upd = calls.find((c) => c.text.startsWith('UPDATE "AttributeValue"'));
    expect(upd?.params).toEqual([TENANT_ID, 'val-1', null]);
    await expect(inTenant(() => svc.removeValue('val-1'))).resolves.toEqual({
      message: 'Value deleted',
    });
    await expect(inTenant(() => svc.remove('attr-1'))).resolves.toEqual({
      message: 'Attribute deleted',
    });

    const empty = makeDatabase(() => []);
    const svc2 = new AttributesService(
      makePrisma() as never,
      empty.database as never,
      enabled(),
    );
    await expect(inTenant(() => svc2.remove('nope'))).rejects.toMatchObject({
      code: 'P2025',
    });
    await expect(
      inTenant(() => svc2.removeValue('nope')),
    ).rejects.toMatchObject({ code: 'P2025' });
    await expect(
      inTenant(() => svc2.addValue('nope', { value: 'X' })),
    ).rejects.toBeInstanceOf(NotFoundException);
  });
});
