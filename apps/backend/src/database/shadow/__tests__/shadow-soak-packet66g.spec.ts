import { attachSqlFake, installTenantContext } from '../../../testing/sql-fake';
installTenantContext();
import * as fs from 'fs';
import * as path from 'path';
import { ClosureFlagsService } from '../../flags';
import { runWithTenant } from '../../../tenancy/tenant-context';
import { AttributesService } from '../../../attributes/attributes.service';
import { SmtpSettingsService } from '../../../smtp-settings/smtp-settings.service';
import { CommissionsService } from '../../../commissions/commissions.service';
import { GatewayConfigController } from '../../../gateways/gateway-config.controller';
import { AuthSettingsService } from '../../../auth-settings/auth-settings.service';
import { StorageService } from '../../../storage/storage.service';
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
 * Packet66-G shadow/soak tranche (DEC-27, flag OFF, no soak run):
 * gate/presence/probe pure reads
 * attributes.update-existence (update/updateValue 404 id
 * gates only)/smtp-settings.public-presence (steady-state
 * public projection + hasPassword boolean only, resolve
 * create/migrate excluded)/commissions.delete-rule (rule
 * id gate only, delete cascade excluded)/payments.
 * settlement-account (existing-account probe only, ensure
 * create/mapping excluded)/auth-settings.secret (presence
 * list only, decrypt/upsert excluded)/storage.external-
 * config (masked config rows only, access/secret values
 * presence-only, deletes/writes excluded) get companions
 * (182 total / 546 env names) and shadowReadOrNull wiring
 * at primary read sites only. Write/money/stock/secret/
 * send legs are never shadowed/dual-executed. Money/
 * stock writes stay readback-only, never dual-executed.
 * settings.reads stays deferred (write-in-read). The
 * +18 env names are appended empty/OFF to all 4 surfaces
 * in this batch. Diffs hashed, raw values never logged;
 * kill-switch wins; no tenant never shadows.
 */

const ROOT = path.resolve(__dirname, '..', '..', '..', '..', '..', '..');
const read = (rel: string): string =>
  fs.readFileSync(path.join(ROOT, rel), 'utf8');
const TENANT = '11111111-2222-4333-8444-555555555555';
const inTenant = <T>(fn: () => Promise<T>): Promise<T> =>
  runWithTenant({ tenantId: TENANT, slug: 'test' }, fn);
const TRANCHE = [
  'attributes.update-existence',
  'smtp-settings.public-presence',
  'commissions.delete-rule',
  'payments.settlement-account',
  'auth-settings.secret',
  'storage.external-config',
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

describe('packet66-G companions (OFF, +18 surfaces appended)', () => {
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
      'attributes.writes',
      'smtp-settings.secret',
      'commissions.writes',
      'commissions.engine',
      'gateways.writes',
      'orders.create',
      'stock.managed-operate',
      'settings.reads',
    ]) {
      expect(() => assertDualReadEligible(key)).toThrow(
        /readback-only|no shadow companion/,
      );
    }
    expect(shadowCompanionFor('settings.reads')).toBeUndefined();
  });

  it('tranche +18 exact names; surfaces 546 appended OFF', () => {
    const tranche = TRANCHE.flatMap((k) => shadowCompanionEnvNames(k));
    expect(tranche).toEqual([
      'DRIZZLE_SHADOW_CLOSURE_ATTRIBUTES_UPDATE_EXISTENCE',
      'DRIZZLE_SHADOW_CLOSURE_ATTRIBUTES_UPDATE_EXISTENCE_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_ATTRIBUTES_UPDATE_EXISTENCE_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_SMTP_SETTINGS_PUBLIC_PRESENCE',
      'DRIZZLE_SHADOW_CLOSURE_SMTP_SETTINGS_PUBLIC_PRESENCE_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_SMTP_SETTINGS_PUBLIC_PRESENCE_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_COMMISSIONS_DELETE_RULE',
      'DRIZZLE_SHADOW_CLOSURE_COMMISSIONS_DELETE_RULE_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_COMMISSIONS_DELETE_RULE_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_PAYMENTS_SETTLEMENT_ACCOUNT',
      'DRIZZLE_SHADOW_CLOSURE_PAYMENTS_SETTLEMENT_ACCOUNT_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_PAYMENTS_SETTLEMENT_ACCOUNT_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_AUTH_SETTINGS_SECRET',
      'DRIZZLE_SHADOW_CLOSURE_AUTH_SETTINGS_SECRET_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_AUTH_SETTINGS_SECRET_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_STORAGE_EXTERNAL_CONFIG',
      'DRIZZLE_SHADOW_CLOSURE_STORAGE_EXTERNAL_CONFIG_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_STORAGE_EXTERNAL_CONFIG_SAMPLE_RATE',
    ]);
    expect(allShadowCompanionEnvNames().slice(528)).toEqual(tranche);
    for (const entry of renderPortainerCompanions().slice(528)) {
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

describe('packet66-G service wiring (Prisma live truth)', () => {
  it('attribute update gate OFF/killed/no-tenant: repo never called; ON id zero-diff, update Prisma once', async () => {
    const make = (shadow: ShadowCompareService) => {
      const update = jest.fn(async () => ({ id: 'a1', name: 'Color' }));
      const svc = new AttributesService(
        {
          attribute: {
            findFirst: jest.fn(async () => ({ id: 'a1' })),
            update,
          },
        } as never,
        undefined,
        flagsOff(),
        shadow,
      );
      const repo = {
        findAttributeId: jest.fn(async () => ({ id: 'a1' })),
        findValueId: jest.fn(async () => ({ id: 'v1' })),
      };
      (svc as never as { updateExistenceRepo: unknown }).updateExistenceRepo =
        repo;
      return { svc, repo, update };
    };
    for (const mode of ['off', 'killed'] as const) {
      const shadow = shadowFor('attributes.update-existence', mode);
      const { svc, repo } = make(shadow);
      await expect(
        inTenant(() => svc.update('a1', { name: 'Color' } as never)),
      ).resolves.toMatchObject({ id: 'a1' });
      await shadow.drain();
      expect(repo.findAttributeId).not.toHaveBeenCalled();
      if (mode === 'killed') {
        expect(shadow.killSwitchState().tripped).toBe(true);
      }
    }
    const shadowNoTenant = shadowFor('attributes.update-existence', 'on');
    const noTenant = make(shadowNoTenant);
    await expect(
      noTenant.svc.update('a1', { name: 'Color' } as never),
    ).resolves.toMatchObject({ id: 'a1' });
    await shadowNoTenant.drain();
    expect(noTenant.repo.findAttributeId).not.toHaveBeenCalled();

    const events: unknown[] = [];
    const shadow = shadowFor('attributes.update-existence', 'on', (e) =>
      events.push(e),
    );
    const { svc, repo, update } = make(shadow);
    await expect(
      inTenant(() => svc.update('a1', { name: 'Color' } as never)),
    ).resolves.toMatchObject({ id: 'a1' });
    await shadow.drain();
    expect(repo.findAttributeId).toHaveBeenCalledWith(TENANT, 'a1');
    expect(update).toHaveBeenCalledTimes(1);
    expect(events).toHaveLength(0);
  });

  it('smtp public presence ON: projection zero-diff, ciphertext never compared', async () => {
    const events: unknown[] = [];
    const shadow = shadowFor('smtp-settings.public-presence', 'on', (e) =>
      events.push(e),
    );
    const pub = {
      mode: 'BYO',
      enabled: true,
      host: 'smtp.example.com',
      port: 587,
      username: 'mailer',
      hasPassword: true,
      encryption: 'STARTTLS',
      fromEmail: 'a@example.com',
      fromName: 'A',
    };
    const svc = new SmtpSettingsService(
      {
        smtpConfig: {
          findUnique: jest.fn(async () => ({
            mode: 'BYO',
            enabled: true,
            host: 'smtp.example.com',
            port: 587,
            username: 'mailer',
            passwordEncrypted: 'ciphertext-never-compared',
            encryption: 'STARTTLS',
            fromEmail: 'a@example.com',
            fromName: 'A',
          })),
        },
      } as never,
      {} as never,
      undefined,
      flagsOff(),
      shadow,
    );
    const repo = {
      findPublicPresence: jest.fn(async () => ({ ...pub })),
    };
    (svc as never as { presenceDrizzle: unknown }).presenceDrizzle = repo;
    (svc as never as { platformFetch: unknown }).platformFetch = jest.fn(
      async () => null,
    );
    const result: any = await inTenant(() => svc.getSettings(TENANT));
    await shadow.drain();
    expect(repo.findPublicPresence).toHaveBeenCalledWith(TENANT);
    expect(result).toMatchObject(pub);
    expect(JSON.stringify(result)).not.toContain('ciphertext');
    expect(events).toHaveLength(0);
  });

  it('commission delete gate ON: id zero-diff, delete Prisma once', async () => {
    const events: unknown[] = [];
    const shadow = shadowFor('commissions.delete-rule', 'on', (e) =>
      events.push(e),
    );
    const del = jest.fn(async () => ({ id: 'r1' }));
    const svc = new CommissionsService(
      {
        commissionRule: {
          findFirst: jest.fn(async () => ({ id: 'r1' })),
          delete: del,
        },
      } as never,
      {} as never,
      undefined,
      flagsOff(),
      shadow,
    );
    const repo = {
      findLegacyRuleId: jest.fn(async () => ({ id: 'r1' })),
    };
    (svc as never as { drizzleRepo: unknown }).drizzleRepo = repo;
    await expect(inTenant(() => svc.deleteRule('r1'))).resolves.toEqual({
      success: true,
      id: 'r1',
    });
    await shadow.drain();
    expect(repo.findLegacyRuleId).toHaveBeenCalledWith(TENANT, 'r1');
    expect(del).toHaveBeenCalledTimes(1);
    expect(events).toHaveLength(0);
  });

  it('settlement probe ON: account row zero-diff, ensure Prisma once, no create/mapping', async () => {
    const events: unknown[] = [];
    const shadow = shadowFor('payments.settlement-account', 'on', (e) =>
      events.push(e),
    );
    const account = {
      id: 'acc1',
      code: 'bkash',
      type: 'asset',
      isActive: true,
      isGroup: false,
      isSystem: true,
    };
    const create = jest.fn(async () => account);
    const gwUpdate = jest.fn(async () => ({}));
    const database = {
      withTenant: jest.fn(
        async (_t: string, fn: (tx: unknown) => unknown) =>
          fn({ query: jest.fn(async () => [{ ...account }]) }),
      ),
    };
    const ctl = new GatewayConfigController(
      {
        account: {
          findFirst: jest.fn(async () => ({ ...account })),
          create,
        },
        paymentGateway: { update: gwUpdate },
      } as never,
      undefined,
      database as never,
      flagsOff(),
      shadow,
    );
    const ensure = (
      ctl as never as {
        ensureSettlementAccount: (g: unknown) => Promise<unknown>;
      }
    ).ensureSettlementAccount.bind(ctl);
    const result = await inTenant(() =>
      ensure({ id: 'g1', code: 'bkash', name: 'bKash', accountId: null }),
    );
    await shadow.drain();
    expect(result).toEqual({ accountId: null, created: false, mapped: false });
    expect(database.withTenant).toHaveBeenCalledTimes(1);
    expect(create).not.toHaveBeenCalled();
    expect(gwUpdate).not.toHaveBeenCalled();
    expect(events).toHaveLength(0);
  });

  it('auth-settings presence ON: presence list zero-diff, ciphertext never compared', async () => {
    const events: unknown[] = [];
    const shadow = shadowFor('auth-settings.secret', 'on', (e) =>
      events.push(e),
    );
    const findMany = jest.fn(async (arg?: { select?: unknown }) =>
      arg?.select
        ? [
            {
              providerName: 'google',
              isEnabled: true,
              clientId: 'cipher-id-never-compared',
              clientSecret: 'cipher-secret-never-compared',
            },
          ]
        : [
            {
              id: 's1',
              providerName: 'google',
              isEnabled: true,
              clientId: 'cipher-id-never-compared',
              clientSecret: 'cipher-secret-never-compared',
            },
          ],
    );
    const svc = new AuthSettingsService(attachSqlFake({ authSettings: { findMany } } as never), attachSqlFake({ authSettings: { findMany } } as never) as never, flagsOff(), shadow);
    const repo = {
      listPresence: jest.fn(async () => [
        {
          providerName: 'google',
          isEnabled: true,
          hasClientId: true,
          hasClientSecret: true,
        },
      ]),
    };
    (svc as never as { drizzle: unknown }).drizzle = repo;
    const result = await inTenant(() => svc.findAll());
    await shadow.drain();
    expect(repo.listPresence).toHaveBeenCalledWith(TENANT);
    expect(findMany).toHaveBeenCalledTimes(2);
    expect(result).toHaveLength(1);
    expect(events).toHaveLength(0);
    expect(JSON.stringify(events)).not.toContain('cipher');
  });

  it('storage external-config ON: masked rows zero-diff, secret never compared', async () => {
    const events: unknown[] = [];
    const shadow = shadowFor('storage.external-config', 'on', (e) =>
      events.push(e),
    );
    const liveRows = [
      { key: 'storage_provider', value: 'local' },
      { key: 'storage_r2_secret_key', value: 'secret-never-compared' },
    ];
    const findMany = jest.fn(async () => liveRows);
    const svc = new StorageService(attachSqlFake({ systemSetting: { findMany } } as never), undefined, attachSqlFake({ systemSetting: { findMany } } as never) as never, flagsOff(), shadow);
    const repo = {
      configRowsPresence: jest.fn(async () => [
        { key: 'storage_provider', value: 'local', hasValue: true },
        { key: 'storage_r2_secret_key', value: null, hasValue: true },
      ]),
    };
    (svc as never as { drizzle: unknown }).drizzle = repo;
    const result = await inTenant(() => svc.getConfig());
    await shadow.drain();
    expect(repo.configRowsPresence).toHaveBeenCalledWith(
      TENANT,
      expect.arrayContaining(['storage_provider', 'storage_r2_secret_key']),
    );
    expect(findMany).toHaveBeenCalledTimes(2);
    expect(result.provider).toBe('local');
    expect(events).toHaveLength(0);
    expect(JSON.stringify(events)).not.toContain('secret-never');
  });
});
