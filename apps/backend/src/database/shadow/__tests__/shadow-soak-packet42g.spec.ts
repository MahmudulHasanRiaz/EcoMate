import { attachSqlFake, installTenantContext } from '../../../testing/sql-fake';
installTenantContext();
import * as fs from 'fs';
import * as path from 'path';
import { ClosureFlagsService } from '../../flags';
import { runWithTenant } from '../../../tenancy/tenant-context';
import { AttributesService } from '../../../attributes/attributes.service';
import { BrandsService } from '../../../brands/brands.service';
import { CategoriesService } from '../../../categories/categories.service';
import { ReviewsService } from '../../../reviews/reviews.service';
import { ShippingService } from '../../../shipping/shipping.service';
import { TagsService } from '../../../tags/tags.service';
import {
  SHADOW_COMPANIONS,
  allShadowCompanionEnvNames,
  assertDualReadEligible,
  renderComposeCompanions,
  renderEnvExampleCompanions,
  renderPortainerCompanions,
  shadowCompanionFor,
} from '../shadow-companions';
import { ShadowCompareService } from '../shadow.service';
import {
  WIRED_DUAL_READ_KEYS,
  buildSoakChecklist,
  renderSoakChecklistMarkdown,
} from '../soak-checklist';

/**
 * Packet42-G shadow/soak tranche (DEC-27, flag OFF, no soak run):
 * next 6 dual-read closures — storefront catalogue reads
 * categories/brands/attributes/tags/reviews/shipping — get
 * companions (38 total / 114 env names, OFF on all surfaces) and
 * shadowReadOrNull wiring at their primary read sites. Money/stock
 * writes remain readback-only, never dual-executed; diffs hashed,
 * raw values never logged; kill-switch wins; no tenant context
 * (public route) never shadows. Remaining read closures stay
 * sampled cohort-flip until their tranche.
 */

const ROOT = path.resolve(__dirname, '..', '..', '..', '..', '..', '..');
const read = (rel: string): string =>
  fs.readFileSync(path.join(ROOT, rel), 'utf8');
const TENANT = '11111111-2222-4333-8444-555555555555';
const inTenant = <T>(fn: () => Promise<T>): Promise<T> =>
  runWithTenant({ tenantId: TENANT, slug: 'test' }, fn);
const TRANCHE = [
  'categories.reads',
  'brands.reads',
  'attributes.reads',
  'tags.reads',
  'reviews.reads',
  'shipping.reads',
] as const;

const flagsOff = () =>
  new ClosureFlagsService({
    env: {} as NodeJS.ProcessEnv,
    auditLog: () => {},
    warnLog: () => {},
  });

const shadowFor = (
  key: string,
  mode: 'off' | 'on' | 'killed',
  diffSink: (event: unknown) => void = () => {},
) =>
  new ShadowCompareService({
    env: (mode === 'off'
      ? {}
      : {
          DRIZZLE_SHADOW_ENABLED: 'true',
          [`DRIZZLE_SHADOW_CLOSURE_${key.toUpperCase().replace(/[.-]/g, '_')}`]:
            'true',
          [`DRIZZLE_SHADOW_CLOSURE_${key
            .toUpperCase()
            .replace(/[.-]/g, '_')}_TENANTS`]: TENANT,
          ...(mode === 'killed' ? { DRIZZLE_SHADOW_KILL_SWITCH: 'true' } : {}),
        }) as NodeJS.ProcessEnv,
    auditLog: () => {},
    warnLog: () => {},
    diffSink: diffSink as never,
    rng: () => 0,
  });

describe('packet42-G companions + surfaces', () => {
  it('6 tranche closures dual-read eligible, wired, checklist OFF', () => {
    for (const key of TRANCHE) {
      expect(shadowCompanionFor(key)?.mode).toBe('dual-read');
      expect(assertDualReadEligible(key).class).toBe('high-traffic-read');
      expect(WIRED_DUAL_READ_KEYS).toContain(key);
      const checklist = buildSoakChecklist(key);
      expect(checklist.shadowWired).toBe(true);
      expect(checklist.env.shadowCompanions).toHaveLength(3);
      expect(checklist.preconditions.some((g) => g.id === 'C-P8-wiring')).toBe(
        false,
      );
      expect(renderSoakChecklistMarkdown(checklist)).toContain(
        'Flag state today: OFF',
      );
    }
    expect(SHADOW_COMPANIONS).toHaveLength(182) // +6 packet61-G; // +6 packet57-G; // +6 packet56-G // +6 packet55-G // +6 packet54-G // +6 packet53-G // +6 packet51-G // +6 packet47-G
    expect(allShadowCompanionEnvNames()).toHaveLength(546) // +18 packet61-G, surfaces pending coordinator; // +18 packet57-G; // +18 packet56-G, surfaces pending coordinator // +18 packet55-G // +18 packet54-G, appended OFF all surfaces // +18 packet53-G, surfaces pending coordinator // +18 packet51-G, surfaces pending coordinator // packet47-G, +18 pending coordinator surfaces
    // Money/stock safety line unchanged.
    for (const c of SHADOW_COMPANIONS.filter(
      (x) => x.mode === 'readback-only',
    )) {
      expect(() => assertDualReadEligible(c.key)).toThrow(/readback-only/);
    }
  });

  it('168 companions OFF verbatim on all four surfaces', () => {
    expect(read('docker-compose.yml')).toContain(
      renderComposeCompanions().split('\n').slice(0, 204).join('\n'),
    ); // packet46-G +18 pending coordinator surface append
    for (const rel of ['.env.example', 'apps/backend/.env.example']) {
      expect(read(rel)).toContain(
        renderEnvExampleCompanions().split('\n').slice(0, 204).join('\n'),
      );
    }
    const stack = JSON.parse(read('portainer/portainer-stack.json')) as {
      env: Array<{ name: string; default?: string; label?: string }>;
    };
    for (const entry of renderPortainerCompanions().slice(0, 186)) {
      // 47G portainer append {name,value}, present empty
      expect(stack.env.find((e) => e.name === entry.name)).toEqual(entry);
      expect(entry.default).toBe('');
    }
    for (const rel of [
      'docker-compose.yml',
      '.env.example',
      'apps/backend/.env.example',
      'portainer/portainer-stack.json',
    ]) {
      expect(read(rel)).not.toMatch(
        /DRIZZLE_SHADOW_CLOSURE_(CATEGORIES|BRANDS|ATTRIBUTES|TAGS|REVIEWS|SHIPPING)_READS[=:] ?true/,
      );
    }
  });
});

describe('packet42-G service wiring (Prisma live truth)', () => {
  it('brands OFF/killed/no-tenant: repo never called; ON: detached compare, hashed diff only', async () => {
    const rows = [{ id: 'b1', name: 'SECRET-BRAND-NAME' }];
    const prisma = {
      brand: { findMany: jest.fn(async () => rows) },
    } as never;

    for (const mode of ['off', 'killed'] as const) {
      const shadow = shadowFor('brands.reads', mode);
      const svc = new BrandsService(attachSqlFake(prisma), attachSqlFake(prisma) as never, flagsOff(), shadow);
      const repo = { findAll: jest.fn(async () => rows) };
      (svc as never as { drizzleReads: unknown }).drizzleReads = repo;
      await expect(inTenant(() => svc.findAll())).resolves.toBe(rows);
      await shadow.drain();
      expect(repo.findAll).not.toHaveBeenCalled();
      if (mode === 'killed') {
        expect(shadow.killSwitchState().tripped).toBe(true);
      }
    }

    // Public route, no tenant context: never shadows even when ON.
    const shadowOn = shadowFor('brands.reads', 'on');
    const svcPublic = new BrandsService(attachSqlFake(prisma), attachSqlFake(prisma) as never, flagsOff(), shadowOn);
    const repoPublic = { findAll: jest.fn(async () => rows) };
    (svcPublic as never as { drizzleReads: unknown }).drizzleReads = repoPublic;
    await expect(svcPublic.findAll()).resolves.toBe(rows);
    await shadowOn.drain();
    expect(repoPublic.findAll).not.toHaveBeenCalled();

    // ON + tenant + diff: live result untouched, diff event hashed.
    const events: unknown[] = [];
    const shadow = shadowFor('brands.reads', 'on', (e) => events.push(e));
    const svc = new BrandsService(attachSqlFake(prisma), attachSqlFake(prisma) as never, flagsOff(), shadow);
    const repo = {
      findAll: jest.fn(async () => [{ id: 'b1', name: 'OTHER-NAME' }]),
    };
    (svc as never as { drizzleReads: unknown }).drizzleReads = repo;
    await expect(inTenant(() => svc.findAll(true))).resolves.toBe(rows);
    await shadow.drain();
    expect(repo.findAll).toHaveBeenCalledWith(TENANT, true);
    expect(events).toHaveLength(1);
    const serialized = JSON.stringify(events[0]);
    expect(serialized).not.toContain('SECRET-BRAND-NAME');
    expect(serialized).not.toContain('OTHER-NAME');
    expect(serialized).toContain('prismaHash');
    expect(serialized).not.toContain(TENANT);
  });

  it('attributes/tags/shipping ON: repo compared, OFF: Prisma only', async () => {
    const attrRows = [{ id: 'a1' }];
    const attrShadow = shadowFor('attributes.reads', 'on');
    const attributes = new AttributesService(attachSqlFake({ attribute: { findMany: jest.fn(async () => attrRows) } } as never,
      undefined,
      flagsOff(),
      attrShadow,), attachSqlFake({ attribute: { findMany: jest.fn(async () => attrRows) } } as never,
      undefined,
      flagsOff(),
      attrShadow,) as never);
    const attrRepo = { findAll: jest.fn(async () => attrRows) };
    (attributes as never as { drizzleReads: unknown }).drizzleReads = attrRepo;
    await expect(inTenant(() => attributes.findAll())).resolves.toBe(attrRows);
    await attrShadow.drain();
    expect(attrRepo.findAll).toHaveBeenCalledWith(TENANT);

    const tagRows = [{ id: 't1' }];
    const tagShadow = shadowFor('tags.reads', 'off');
    const tags = new TagsService(attachSqlFake({ tag: { findMany: jest.fn(async () => tagRows) } } as never,
      undefined,
      flagsOff(),
      tagShadow,), attachSqlFake({ tag: { findMany: jest.fn(async () => tagRows) } } as never,
      undefined,
      flagsOff(),
      tagShadow,) as never);
    const tagRepo = { findFacets: jest.fn(async () => tagRows) };
    (tags as never as { drizzleRepo: unknown }).drizzleRepo = tagRepo;
    await expect(inTenant(() => tags.findFacets())).resolves.toBe(tagRows);
    await tagShadow.drain();
    expect(tagRepo.findFacets).not.toHaveBeenCalled();

    const shipRows = [{ id: 's1' }];
    const shipShadow = shadowFor('shipping.reads', 'on');
    const shipping = new ShippingService(
      {
        shippingOption: { findMany: jest.fn(async () => shipRows) },
      } as never,
      undefined,
      undefined,
      flagsOff(),
      shipShadow,
    );
    const shipRepo = { findActiveOptions: jest.fn(async () => shipRows) };
    (shipping as never as { drizzleReads: unknown }).drizzleReads = shipRepo;
    await expect(inTenant(() => shipping.findActiveOptions())).resolves.toBe(
      shipRows,
    );
    await shipShadow.drain();
    expect(shipRepo.findActiveOptions).toHaveBeenCalledWith(TENANT);
  });

  it('reviews findAll: identical assembled shape compares zero-diff', async () => {
    const data = [{ id: 'r1', rating: 5 }];
    const events: unknown[] = [];
    const shadow = shadowFor('reviews.reads', 'on', (e) => events.push(e));
    const reviews = new ReviewsService(
      {
        review: {
          findMany: jest.fn(async () => data),
          count: jest.fn(async () => 1),
        },
      } as never,
      undefined,
      undefined,
      flagsOff(),
      shadow,
    );
    const repo = {
      findAll: jest.fn(async () => ({ data, total: 1 })),
    };
    (reviews as never as { drizzleReads: unknown }).drizzleReads = repo;
    const result = await inTenant(() => reviews.findAll({ page: 1 }));
    expect(result).toEqual({
      data,
      meta: { total: 1, page: 1, perPage: 10, totalPages: 1 },
    });
    await shadow.drain();
    expect(repo.findAll).toHaveBeenCalledTimes(1);
    expect(events).toHaveLength(0);
  });

  it('categories: cache hit samples nothing; miss shadows raw rows', async () => {
    const rows = [{ id: 'c1', parentId: null, image: null }];
    const prisma = {
      category: { findMany: jest.fn(async () => rows) },
    } as never;
    const media = {} as never;
    const resolver = { resolve: jest.fn(async () => ({})) } as never;

    const hitShadow = shadowFor('categories.reads', 'on');
    const cached = [{ id: 'cached' }];
    const hitSvc = new CategoriesService(
      prisma,
      media,
      resolver,
      {
        get: jest.fn(async () => cached),
        set: jest.fn(async () => {}),
      } as never,
      undefined,
      flagsOff(),
      hitShadow,
    );
    const hitRepo = { findTree: jest.fn(async () => rows) };
    (hitSvc as never as { drizzleReads: unknown }).drizzleReads = hitRepo;
    await expect(inTenant(() => hitSvc.findTree())).resolves.toBe(cached);
    await hitShadow.drain();
    expect(hitRepo.findTree).not.toHaveBeenCalled();

    const shadow = shadowFor('categories.reads', 'on');
    const svc = new CategoriesService(
      prisma,
      media,
      resolver,
      {
        get: jest.fn(async () => null),
        set: jest.fn(async () => {}),
      } as never,
      undefined,
      flagsOff(),
      shadow,
    );
    const repo = { findTree: jest.fn(async () => rows) };
    (svc as never as { drizzleReads: unknown }).drizzleReads = repo;
    const tree = await inTenant(() => svc.findTree());
    expect(tree).toHaveLength(1);
    expect(tree[0].id).toBe('c1');
    await shadow.drain();
    expect(repo.findTree).toHaveBeenCalledWith(TENANT);
  });
});
