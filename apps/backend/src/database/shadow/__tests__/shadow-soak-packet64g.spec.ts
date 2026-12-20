import { installTenantContext } from '../../../testing/sql-fake';
installTenantContext();
import * as fs from 'fs';
import * as path from 'path';
import { ClosureFlagsService } from '../../flags';
import { runWithTenant } from '../../../tenancy/tenant-context';
import { JobPostingsService } from '../../../job-postings/job-postings.service';
import { InboxInternalController } from '../../../inbox/inbox-internal.controller';
import { AttributesService } from '../../../attributes/attributes.service';
import { MarketingConnectionsService } from '../../../marketing/marketing-connections.service';
import { BridgeConfigPushService } from '../../../stores/bridge-config-push.service';
import { DistributionService } from '../../../stores/distribution/distribution.service';
import {
  SHADOW_COMPANIONS,
  allShadowCompanionEnvNames,
  assertDualReadEligible,
  renderPortainerCompanions,
  shadowCompanionEnvNames,
  shadowCompanionFor,
} from '../shadow-companions';
import { ShadowCompareService } from '../shadow.service';
import {
  WIRED_DUAL_READ_KEYS,
  buildSoakChecklist,
  renderSoakChecklistMarkdown,
} from '../soak-checklist';

/**
 * Packet64-G shadow/soak tranche (DEC-27, flag OFF, no soak run):
 * probe/presence/payload/pre-read pure reads
 * job-postings.unique-slug-probe (candidate id probe only)/
 * inbox.internal-start-connection-presence (CONNECTED
 * WhatsApp probe only)/attributes.add-value-existence
 * (404+409 id gates only)/marketing.disconnect-connection-
 * presence (disconnect probe only)/stores.bridge-config-
 * push (config payload sources only)/stores.distribution-
 * bulk (bulkSet pre-reads only) get companions (170 total /
 * 510 env names) and shadowReadOrNull wiring at primary
 * read sites only. Write/money/stock/secret/send legs are
 * never shadowed/dual-executed: posting create/salary,
 * operator profile + conversation create/reopen, attribute
 * value create, provider revocation + token wipe/
 * deactivate/audit, bridge provider push + store secrets,
 * per-row assignment upserts. Money/stock writes stay
 * readback-only, never dual-executed. settings.reads
 * stays deferred (write-in-read). The +18 env names are
 * appended empty/OFF to all 4 surfaces in this batch.
 * Diffs hashed, raw values never logged; kill-switch
 * wins; no tenant never shadows.
 */

const ROOT = path.resolve(__dirname, '..', '..', '..', '..', '..', '..');
const read = (rel: string): string =>
  fs.readFileSync(path.join(ROOT, rel), 'utf8');
const TENANT = '11111111-2222-4333-8444-555555555555';
const inTenant = <T>(fn: () => Promise<T>): Promise<T> =>
  runWithTenant({ tenantId: TENANT, slug: 'test' }, fn);
const TRANCHE = [
  'job-postings.unique-slug-probe',
  'inbox.internal-start-connection-presence',
  'attributes.add-value-existence',
  'marketing.disconnect-connection-presence',
  'stores.bridge-config-push',
  'stores.distribution-bulk',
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

describe('packet64-G companions (OFF, +18 surfaces appended)', () => {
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
    expect(SHADOW_COMPANIONS).toHaveLength(182);
    expect(allShadowCompanionEnvNames()).toHaveLength(546);
    for (const c of SHADOW_COMPANIONS.filter(
      (x) => x.mode === 'readback-only',
    )) {
      expect(() => assertDualReadEligible(c.key)).toThrow(/readback-only/);
    }
    // Write/money/stock/secret/send legs of this tranche + deferred.
    for (const key of [
      'job-postings.writes',
      'inbox.writes',
      'attributes.writes',
      'marketing.writes',
      'stores.writes',
      'orders.create',
      'settings.reads',
    ]) {
      expect(() => assertDualReadEligible(key)).toThrow(
        /readback-only|no shadow companion/,
      );
    }
    expect(shadowCompanionFor('settings.reads')).toBeUndefined();
  });

  it('tranche +18 exact names; surfaces 528 appended OFF', () => {
    const tranche = TRANCHE.flatMap((k) => shadowCompanionEnvNames(k));
    expect(tranche).toEqual([
      'DRIZZLE_SHADOW_CLOSURE_JOB_POSTINGS_UNIQUE_SLUG_PROBE',
      'DRIZZLE_SHADOW_CLOSURE_JOB_POSTINGS_UNIQUE_SLUG_PROBE_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_JOB_POSTINGS_UNIQUE_SLUG_PROBE_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_INBOX_INTERNAL_START_CONNECTION_PRESENCE',
      'DRIZZLE_SHADOW_CLOSURE_INBOX_INTERNAL_START_CONNECTION_PRESENCE_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_INBOX_INTERNAL_START_CONNECTION_PRESENCE_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_ATTRIBUTES_ADD_VALUE_EXISTENCE',
      'DRIZZLE_SHADOW_CLOSURE_ATTRIBUTES_ADD_VALUE_EXISTENCE_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_ATTRIBUTES_ADD_VALUE_EXISTENCE_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_MARKETING_DISCONNECT_CONNECTION_PRESENCE',
      'DRIZZLE_SHADOW_CLOSURE_MARKETING_DISCONNECT_CONNECTION_PRESENCE_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_MARKETING_DISCONNECT_CONNECTION_PRESENCE_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_STORES_BRIDGE_CONFIG_PUSH',
      'DRIZZLE_SHADOW_CLOSURE_STORES_BRIDGE_CONFIG_PUSH_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_STORES_BRIDGE_CONFIG_PUSH_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_STORES_DISTRIBUTION_BULK',
      'DRIZZLE_SHADOW_CLOSURE_STORES_DISTRIBUTION_BULK_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_STORES_DISTRIBUTION_BULK_SAMPLE_RATE',
    ]);
    expect(allShadowCompanionEnvNames().slice(492, 510)).toEqual(tranche);
    for (const entry of renderPortainerCompanions().slice(492, 510)) {
      expect(entry.default).toBe('');
    }
    for (const rel of [
      'docker-compose.yml',
      '.env.example',
      'apps/backend/.env.example',
      'portainer/portainer-stack.json',
    ]) {
      const distinct = new Set(
        read(rel).match(/DRIZZLE_SHADOW_CLOSURE_[A-Z0-9_]+/g) ?? [],
      );
      // docker-compose also carries shadow trios for 18 .writes
      // closures outside the companion manifest (546 + 54).
      expect(distinct.size).toBe(rel === 'docker-compose.yml' ? 600 : 546);
      for (const name of tranche) {
        expect(distinct.has(name)).toBe(true);
      }
    }
  });
});

describe('packet64-G service wiring (Prisma live truth)', () => {
  it('slug probe OFF/killed/no-tenant: repo never called; ON id zero-diff', async () => {
    const make = (shadow: ShadowCompareService) => {
      const svc = new JobPostingsService(
        {
          jobPosting: {
            findFirst: jest.fn(async ({ where }: any) =>
              where.slug === 'dev' ? { id: 'j1' } : null,
            ),
          },
        } as never,
        {} as never,
        undefined,
        flagsOff(),
        shadow,
      );
      const repo = {
        findPostingIdBySlug: jest.fn(async (_t: string, slug: string) =>
          slug === 'dev' ? { id: 'j1' } : null,
        ),
      };
      (svc as never as { uniqueSlugProbeRepo: unknown }).uniqueSlugProbeRepo =
        repo;
      const uniqueSlug = (
        svc as never as { uniqueSlug: (b: string) => Promise<string> }
      ).uniqueSlug.bind(svc);
      return { repo, uniqueSlug };
    };
    for (const mode of ['off', 'killed'] as const) {
      const shadow = shadowFor('job-postings.unique-slug-probe', mode);
      const { repo, uniqueSlug } = make(shadow);
      await expect(inTenant(() => uniqueSlug('dev'))).resolves.toBe('dev-2');
      await shadow.drain();
      expect(repo.findPostingIdBySlug).not.toHaveBeenCalled();
      if (mode === 'killed') {
        expect(shadow.killSwitchState().tripped).toBe(true);
      }
    }
    const shadowNoTenant = shadowFor('job-postings.unique-slug-probe', 'on');
    const noTenant = make(shadowNoTenant);
    await expect(noTenant.uniqueSlug('dev')).resolves.toBe('dev-2');
    await shadowNoTenant.drain();
    expect(noTenant.repo.findPostingIdBySlug).not.toHaveBeenCalled();

    const events: unknown[] = [];
    const shadow = shadowFor('job-postings.unique-slug-probe', 'on', (e) =>
      events.push(e),
    );
    const { repo, uniqueSlug } = make(shadow);
    await expect(inTenant(() => uniqueSlug('dev'))).resolves.toBe('dev-2');
    await shadow.drain();
    expect(repo.findPostingIdBySlug).toHaveBeenCalledWith(TENANT, 'dev');
    expect(repo.findPostingIdBySlug).toHaveBeenCalledWith(TENANT, 'dev-2');
    expect(events).toHaveLength(0);
  });

  it('inbox start probe ON: presence zero-diff, conversation write Prisma once', async () => {
    const events: unknown[] = [];
    const shadow = shadowFor(
      'inbox.internal-start-connection-presence',
      'on',
      (e) => events.push(e),
    );
    const create = jest.fn(async () => ({
      id: 'c1',
      status: 'OPEN',
      assignedToUserId: 'p1',
    }));
    const ctl = new InboxInternalController(
      {} as never,
      {} as never,
      {
        userProfile: {
          findFirst: jest.fn(async () => ({
            id: 'p1',
            firstName: 'Operator',
            lastName: 'Operator',
            status: 'active',
          })),
        },
        inboxChannelConnection: {
          findFirst: jest.fn(async () => ({
            id: 'conn1',
            channel: 'WHATSAPP',
            status: 'CONNECTED',
            accessTokenEnc: 'ciphertext-never-compared',
            refreshTokenEnc: null,
          })),
        },
        inboxConversation: {
          findFirst: jest.fn(async () => null),
          create,
        },
      } as never,
      undefined,
      flagsOff(),
      shadow,
    );
    const repo = {
      findConnectedWhatsAppConnection: jest.fn(async () => ({
        id: 'conn1',
        channel: 'WHATSAPP',
        status: 'CONNECTED',
        hasAccessToken: true,
        hasRefreshToken: false,
      })),
    };
    (
      ctl as never as { drizzleInternalStartPresenceRepo: unknown }
    ).drizzleInternalStartPresenceRepo = repo;
    const result: any = await ctl.startConversation(
      {
        'x-system-tenant-id': TENANT,
        'x-operator-id': 'op1',
      } as never,
      { phone: '+8801712345678' },
    );
    await shadow.drain();
    expect(repo.findConnectedWhatsAppConnection).toHaveBeenCalledWith(
      TENANT,
      undefined,
    );
    expect(result).toMatchObject({ conversationId: 'c1', created: true });
    expect(create).toHaveBeenCalledTimes(1);
    expect(events).toHaveLength(0);
  });

  it('attributes gates ON: id bundle zero-diff, value create Prisma once', async () => {
    const events: unknown[] = [];
    const shadow = shadowFor('attributes.add-value-existence', 'on', (e) =>
      events.push(e),
    );
    const create = jest.fn(async () => ({ id: 'v1', value: 'Red' }));
    const svc = new AttributesService(
      {
        attribute: { findFirst: jest.fn(async () => ({ id: 'a1' })) },
        attributeValue: {
          findFirst: jest.fn(async () => null),
          create,
        },
      } as never,
      undefined,
      flagsOff(),
      shadow,
    );
    const repo = {
      findAttributeId: jest.fn(async () => ({ id: 'a1' })),
      findValueId: jest.fn(async () => null),
    };
    (svc as never as { addValueExistenceRepo: unknown }).addValueExistenceRepo =
      repo;
    await expect(
      inTenant(() => svc.addValue('a1', { value: 'Red' } as never)),
    ).resolves.toMatchObject({ id: 'v1' });
    await shadow.drain();
    expect(repo.findAttributeId).toHaveBeenCalledWith(TENANT, 'a1');
    expect(repo.findValueId).toHaveBeenCalledWith(TENANT, 'a1', 'Red');
    expect(create).toHaveBeenCalledTimes(1);
    expect(events).toHaveLength(0);
  });

  it('marketing disconnect probe ON: presence zero-diff, wipe Prisma once', async () => {
    const events: unknown[] = [];
    const shadow = shadowFor(
      'marketing.disconnect-connection-presence',
      'on',
      (e) => events.push(e),
    );
    const update = jest.fn(async () => ({
      id: 'm1',
      status: 'disconnected',
      accessTokenEnc: '',
      refreshTokenEnc: null,
    }));
    const svc = new MarketingConnectionsService(
      {
        marketingConnection: {
          findFirst: jest.fn(async () => ({
            id: 'm1',
            status: 'connected',
            accessTokenEnc: 'ciphertext-never-compared',
            refreshTokenEnc: null,
            platform: { slug: 'meta' },
          })),
          update,
        },
        adAccount: { updateMany: jest.fn(async () => ({ count: 0 })) },
        marketingAuditLog: { create: jest.fn(async () => ({})) },
      } as never,
      {} as never,
      {} as never,
      {} as never,
      undefined,
      undefined,
      undefined,
      flagsOff(),
      shadow,
    );
    const repo = {
      findConnectionExistence: jest.fn(async () => ({
        id: 'm1',
        status: 'connected',
        platformSlug: 'meta',
        hasAccessToken: true,
        hasRefreshToken: false,
      })),
    };
    (
      svc as never as { drizzleDisconnectConnectionPresence: unknown }
    ).drizzleDisconnectConnectionPresence = repo;
    await expect(inTenant(() => svc.disconnect('m1'))).resolves.toMatchObject({
      id: 'm1',
      status: 'disconnected',
    });
    await shadow.drain();
    expect(repo.findConnectionExistence).toHaveBeenCalledWith(TENANT, 'm1');
    expect(update).toHaveBeenCalledTimes(1);
    expect(events).toHaveLength(0);
  });

  it('bridge payload ON: built payload zero-diff, no provider push', async () => {
    const events: unknown[] = [];
    const shadow = shadowFor('stores.bridge-config-push', 'on', (e) =>
      events.push(e),
    );
    const svc = new BridgeConfigPushService(
      {
        coupon: { findMany: jest.fn(async () => []) },
        systemSetting: {
          findMany: jest.fn(async () => [
            { key: 'currency', value: 'BDT' },
            { key: 'delivery_charge', value: '60' },
          ]),
        },
        shippingOption: { findMany: jest.fn(async () => []) },
        shippingZoneGroup: { findMany: jest.fn(async () => []) },
      } as never,
      {} as never,
      undefined,
      undefined,
      flagsOff(),
      shadow,
    );
    const repo = {
      configSources: jest.fn(async () => ({
        coupons: [],
        settings: { currency: 'BDT', delivery_charge: '60' },
        shippingOptions: [],
        zoneGroups: [],
      })),
    };
    (svc as never as { drizzleRepo: unknown }).drizzleRepo = repo;
    const buildPayload = (
      svc as never as { buildPayload: () => Promise<any> }
    ).buildPayload.bind(svc);
    const payload = await inTenant(() => buildPayload());
    await shadow.drain();
    expect(repo.configSources).toHaveBeenCalledWith(
      TENANT,
      expect.arrayContaining(['currency', 'delivery_charge']),
    );
    expect(payload.currency.code).toBe('BDT');
    expect(payload.shipping.defaultCharge).toBe(6000);
    expect(events).toHaveLength(0);
  });

  it('distribution pre-read ON: id/kind zero-diff, upserts Prisma once each', async () => {
    const events: unknown[] = [];
    const shadow = shadowFor('stores.distribution-bulk', 'on', (e) =>
      events.push(e),
    );
    const upsert = jest.fn(async () => ({}));
    const svc = new DistributionService(
      {
        product: {
          findUnique: jest.fn(async () => ({
            id: 'p1',
            productCategories: [],
          })),
        },
        store: {
          findMany: jest.fn(async () => [
            {
              id: 's1',
              kind: 'CUSTOM',
              settings: { secret: 'never-compared' },
            },
            { id: 's2', kind: 'NATIVE' },
          ]),
        },
        productStoreAssignment: { upsert },
      } as never,
      {} as never,
      undefined,
      flagsOff(),
      shadow,
    );
    const repo = {
      distributionBulkInputs: jest.fn(async () => ({
        productExists: true,
        stores: [
          { id: 's1', kind: 'CUSTOM' },
          { id: 's2', kind: 'NATIVE' },
        ],
      })),
    };
    (svc as never as { drizzleBulk: unknown }).drizzleBulk = repo;
    const result = await inTenant(() => svc.bulkSet('p1', 'all_on'));
    await shadow.drain();
    expect(repo.distributionBulkInputs).toHaveBeenCalledWith(TENANT, 'p1');
    expect(result).toMatchObject({
      enqueued: false,
      updated: 1,
      total: 1,
      excludedNativeCount: 1,
    });
    expect(upsert).toHaveBeenCalledTimes(1);
    expect(events).toHaveLength(0);
  });
});
