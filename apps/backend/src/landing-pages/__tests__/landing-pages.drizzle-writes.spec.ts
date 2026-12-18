import {
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { LandingPagesService } from '../landing-pages.service';

/**
 * Dual-path write tests (packet17-G, 'landing-pages.writes').
 * Fakes only: NOT golden proof (DEC-22; packet17g golden).
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const row = {
  tenantId: TENANT_ID,
  id: 'lp-1',
  title: 'Eid Offer',
  slug: 'eid-offer',
  pageType: 'template',
  templateId: null,
  sections: [],
  customHtml: null,
  customCss: null,
  customJs: null,
  productIds: [],
  comboIds: [],
  trackingJson: {},
  isActive: false,
  isDraft: true,
  publishedAt: null,
  createdAt: new Date('2026-12-01T10:00:00.000Z'),
  updatedAt: new Date('2026-12-02T11:30:00.000Z'),
};
const REGISTRY = Object.fromEntries(
  ['landing-pages.reads', 'landing-pages.writes'].map((k) => [
    k,
    { owner: 'drizzle-migration', description: 'test', expiry: 'test' },
  ]),
);
const makeFlags = (env: Record<string, string>) =>
  new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTRY,
    auditLog: () => {},
    warnLog: () => {},
  });
const writesOn = () =>
  makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: 'landing-pages.writes',
  });
type Handler = (t: string, p?: unknown[]) => Record<string, unknown>[];
function makeDb(handler: Handler) {
  const calls: Array<{ text: string; params?: unknown[] }> = [];
  const options: unknown[] = [];
  const query = jest.fn(async (text: string, params?: unknown[]) => {
    calls.push({ text, params });
    return handler(text, params);
  });
  const withTenant = jest.fn(async (_t: string, fn: any, opts?: unknown) => {
    options.push(opts);
    return fn({ query });
  });
  return { database: { withTenant }, withTenant, calls, options };
}
function makePrisma() {
  return {
    landingPage: {
      create: jest.fn().mockResolvedValue(row),
      findFirst: jest.fn().mockResolvedValue(row),
      update: jest.fn().mockResolvedValue(row),
      delete: jest.fn().mockResolvedValue(row),
    },
  };
}
const noCustom = { canUse: jest.fn().mockReturnValue(false) };
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);
const svc = (prisma: any, db: any, flags: any) =>
  new LandingPagesService(prisma, noCustom as never, db, flags);
const happy: Handler = (text) =>
  text.includes('"pageType" AS') ? [{ pageType: 'template' }] : [row];

describe('landing-pages.writes selection', () => {
  it('default off: CRUD stays Prisma, db untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDb(happy);
    const s = svc(prisma, database, makeFlags({}));
    await inTenant(() => s.create({ title: 'Eid Offer', slug: 'eid-offer' }));
    await inTenant(() => s.publish('lp-1'));
    await inTenant(() => s.remove('lp-1'));
    expect(prisma.landingPage.create).toHaveBeenCalledTimes(1);
    expect(prisma.landingPage.update).toHaveBeenCalledTimes(1);
    expect(prisma.landingPage.delete).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled: create INSERT defaults, tenant_id=$1, jsonb binds', async () => {
    const prisma = makePrisma();
    const { database, calls, options } = makeDb(happy);
    const s = svc(prisma, database, writesOn());
    await expect(
      inTenant(() =>
        s.create({ title: 'Eid Offer', slug: 'eid-offer', sections: [{ a: 1 }] }),
      ),
    ).resolves.toEqual(row);
    expect(options).toEqual([{ accessMode: 'read-write', operationClass: 'write' }]);
    expect(calls[0].text).toContain('INSERT INTO "LandingPage" AS lp');
    expect(calls[0].text).toContain('false, true, NULL');
    expect(calls[0].params?.[0]).toBe(TENANT_ID);
    expect(calls[0].params?.[6]).toBe(JSON.stringify([{ a: 1 }]));
    expect(prisma.landingPage.create).not.toHaveBeenCalled();
  });

  it('enabled: slug collision 23505 -> Conflict with slug message', async () => {
    const { database } = makeDb(() => {
      throw Object.assign(new Error('dup'), { code: '23505' });
    });
    const s = svc(makePrisma(), database, writesOn());
    await expect(
      inTenant(() => s.create({ title: 'X', slug: 'eid-offer' })),
    ).rejects.toThrow(new ConflictException('Slug "eid-offer" is already in use'));
  });

  it('enabled: update guard order 404 -> entitlement -> validation', async () => {
    // missing row beats invalid title
    const missing = makeDb(() => []);
    const s1 = svc(makePrisma(), missing.database, writesOn());
    await expect(
      inTenant(() => s1.update('nope', { title: '  ' })),
    ).rejects.toBeInstanceOf(NotFoundException);
    // custom page without entitlement beats invalid title, no UPDATE
    const custom = makeDb((text) =>
      text.includes('"pageType" AS') ? [{ pageType: 'custom' }] : [row],
    );
    const s2 = svc(makePrisma(), custom.database, writesOn());
    await expect(
      inTenant(() => s2.update('lp-1', { title: '  ' })),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(custom.calls.some((c) => c.text.startsWith('UPDATE'))).toBe(false);
    // switching custom -> template allowed
    const s3 = svc(makePrisma(), custom.database, writesOn());
    await expect(
      inTenant(() => s3.update('lp-1', { pageType: 'template' })),
    ).resolves.toEqual(row);
  });

  it('enabled: publish/unpublish/remove shapes + P2025 -> NotFound', async () => {
    const { database, calls } = makeDb(happy);
    const s = svc(makePrisma(), database, writesOn());
    await inTenant(() => s.publish('lp-1'));
    const pub = calls.find((c) => c.text.includes('"publishedAt" ='));
    expect(pub?.text).toContain('"isActive" = true');
    expect(pub?.params).toEqual([TENANT_ID, 'lp-1']);
    await inTenant(() => s.unpublish('lp-1'));
    await expect(inTenant(() => s.remove('lp-1'))).resolves.toEqual(row);
    const missing = makeDb(() => []);
    const s2 = svc(makePrisma(), missing.database, writesOn());
    await expect(inTenant(() => s2.remove('nope'))).rejects.toThrow(
      'Landing page not found',
    );
  });

  it('enabled but unwired: throws, no Prisma fallback', async () => {
    const prisma = makePrisma();
    const s = svc(prisma, undefined, writesOn());
    await expect(
      inTenant(() => s.create({ title: 'X', slug: 'x' })),
    ).rejects.toThrow('landing-pages.writes');
    expect(prisma.landingPage.create).not.toHaveBeenCalled();
  });
});
