import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { CmsPagesService } from '../cms-pages.service';
/** packet17-E 'cms-pages.writes': fakes only; golden = real-DB proof. */

const TENANT_ID = '11111111-2222-4333-8444-555555555555';
function makeFlags(key: string, on: boolean): ClosureFlagsService {
  return new ClosureFlagsService({
    env: (on
      ? { DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: key }
      : {}) as NodeJS.ProcessEnv,
    registry: {
      [key]: {
        owner: 'drizzle-migration',
        description: 'test',
        expiry: 'test',
      },
    },
    auditLog: () => {},
    warnLog: () => {},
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
function inTenant<T>(fn: () => Promise<T>): Promise<T> {
  return runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);
}
const WRITE_OPTS = { accessMode: 'read-write', operationClass: 'write' };

const row = {
  tenantId: TENANT_ID,
  id: 'page-1',
  slug: 'about',
  title: 'About',
  content: 'x',
  isActive: true,
  showInFooter: false,
  sortOrder: 0,
  type: 'content',
  templateKey: null,
  config: null,
  metaDescription: null,
  ogImage: null,
  effectiveDate: null,
  version: 1,
  createdAt: new Date(),
  updatedAt: new Date(),
};
const happy: Handler = (text) => {
  if (text.includes('c.slug = $2')) return [];
  if (text.startsWith('SELECT c.id, c.slug'))
    return [{ id: 'page-1', slug: 'about' }];
  return [row];
};
function makePrisma() {
  return {
    cmsPage: {
      create: jest.fn().mockResolvedValue(row),
      findFirst: jest.fn().mockResolvedValue(null),
      update: jest.fn().mockResolvedValue(row),
      delete: jest.fn().mockResolvedValue(row),
    },
  };
}
describe('cms-pages.writes', () => {
  it('default off: Prisma, database untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase(happy);
    const svc = new CmsPagesService(
      prisma as never,
      {} as never,
      database as never,
      makeFlags('cms-pages.writes', false),
    );
    await inTenant(() =>
      svc.create({ slug: 'about', title: 'About', content: 'x' }),
    );
    expect(prisma.cmsPage.create).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });
  it('enabled: create/update/remove, config ::jsonb, effectiveDate cast', async () => {
    const { database, calls, options } = makeDatabase(happy);
    const svc = new CmsPagesService(
      makePrisma() as never,
      {} as never,
      database as never,
      makeFlags('cms-pages.writes', true),
    );
    await inTenant(() =>
      svc.create({
        slug: 'about',
        title: 'About',
        content: 'x',
        config: { a: 1 },
        effectiveDate: '2027-01-01T00:00:00.000Z',
      }),
    );
    const insert = calls.find((c) =>
      c.text.includes('INSERT INTO "CmsPage" AS c'),
    )!;
    expect(insert.params?.[0]).toBe(TENANT_ID);
    expect(insert.params).toContain(JSON.stringify({ a: 1 }));
    expect(insert.text).toContain("::timestamptz AT TIME ZONE 'UTC'");
    await inTenant(() => svc.update('page-1', { title: 'New' }));
    await expect(inTenant(() => svc.remove('page-1'))).resolves.toEqual({
      message: 'Page deleted',
    });
    expect(options).toEqual(Array(3).fill(WRITE_OPTS));
  });
  it('slug conflict + missing id -> 404; unique race surfaces P2002', async () => {
    const conflict = makeDatabase((t) =>
      t.includes('c.slug') ? [{ id: 'p2' }] : [row],
    );
    const svc = new CmsPagesService(
      makePrisma() as never,
      {} as never,
      conflict.database as never,
      makeFlags('cms-pages.writes', true),
    );
    await expect(
      inTenant(() => svc.create({ slug: 'about', title: 'A', content: 'x' })),
    ).rejects.toThrow('Slug already exists');
    const missing = makeDatabase(() => []);
    const svc2 = new CmsPagesService(
      makePrisma() as never,
      {} as never,
      missing.database as never,
      makeFlags('cms-pages.writes', true),
    );
    await expect(inTenant(() => svc2.remove('nope'))).rejects.toThrow(
      'Page not found',
    );
    const race = makeDatabase((t) => {
      if (t.startsWith('INSERT'))
        throw Object.assign(new Error('dup'), { code: '23505' });
      return [];
    });
    const svc3 = new CmsPagesService(
      makePrisma() as never,
      {} as never,
      race.database as never,
      makeFlags('cms-pages.writes', true),
    );
    await expect(
      inTenant(() => svc3.create({ slug: 'about', title: 'A', content: 'x' })),
    ).rejects.toMatchObject({ code: 'P2002' });
  });
});
