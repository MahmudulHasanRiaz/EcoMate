import { installTenantContext } from '../../../testing/sql-fake';
installTenantContext();
import * as fs from 'fs';
import * as path from 'path';
import { ClosureFlagsService } from '../../flags';
import { runWithTenant } from '../../../tenancy/tenant-context';
import { HrLedgersService } from '../../../hr-ledgers/hr-ledgers.service';
import { MarketingConnectionsService } from '../../../marketing/marketing-connections.service';
import { PaymentJournalService } from '../../../accounting/payment-journal.service';
import { StockRouterService } from '../../../stock/stock-router.service';
import { DispatchCancelService } from '../../../dispatch-cancel/dispatch-cancel.service';
import { NotificationsService } from '../../../notifications/notifications.service';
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
 * Packet59-G shadow/soak tranche (DEC-27, flag OFF, no soak run):
 * presence/gate/evaluate pure reads hr-ledgers.employee-
 * existence/marketing.remove-connection-presence/accounting.
 * gate/stock.gate/dispatch-cancel.evaluate/notifications.
 * send-log (setting-enabled read leg only) get companions
 * (146 total / 438 env names) and shadowReadOrNull wiring at
 * primary read sites only, comparing secret-free projections
 * (id-only, hasAccessToken/hasRefreshToken presence booleans
 * + ad-account count, gate booleans, dispatch rows, setting
 * enabled boolean; Prisma legs projected/redacted before
 * compare so stored token/config values are never compared).
 * Write/money/stock/secret legs are never shadowed/dual-
 * executed: earning/deduction money creates, disconnect/
 * delete/audit, journal posting, stock operate, courier
 * cancel push/apply, notification log create + email
 * dispatch. Money/stock writes stay readback-only, never
 * dual-executed. settings.reads stays deferred (write-in-
 * read). The +18 env names are appended empty/OFF to all 4
 * surfaces in this batch (438 each). Diffs hashed, raw
 * values never logged; kill-switch wins; no tenant never
 * shadows.
 */

const ROOT = path.resolve(__dirname, '..', '..', '..', '..', '..', '..');
const read = (rel: string): string =>
  fs.readFileSync(path.join(ROOT, rel), 'utf8');
const TENANT = '11111111-2222-4333-8444-555555555555';
const inTenant = <T>(fn: () => Promise<T>): Promise<T> =>
  runWithTenant({ tenantId: TENANT, slug: 'test' }, fn);
const TRANCHE = [
  'hr-ledgers.employee-existence',
  'marketing.remove-connection-presence',
  'accounting.gate',
  'stock.gate',
  'dispatch-cancel.evaluate',
  'notifications.send-log',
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

describe('packet59-G companions (OFF, +18 appended all surfaces)', () => {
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
    expect(SHADOW_COMPANIONS).toHaveLength(182) // +6 packet61-G;;
    expect(allShadowCompanionEnvNames()).toHaveLength(546) // +18 packet61-G, surfaces pending coordinator;;
    for (const c of SHADOW_COMPANIONS.filter(
      (x) => x.mode === 'readback-only',
    )) {
      expect(() => assertDualReadEligible(c.key)).toThrow(/readback-only/);
    }
    // Write/money/stock/secret legs of this tranche + deferred.
    for (const key of [
      'payroll.ledger',
      'marketing.writes',
      'accounting.journal-posting',
      'stock.managed-operate',
      'notifications.writes',
      'orders.create',
      'settings.reads',
    ]) {
      expect(() => assertDualReadEligible(key)).toThrow(
        /readback-only|no shadow companion/,
      );
    }
    expect(shadowCompanionFor('settings.reads')).toBeUndefined();
  });

  it('tranche +18 exact names; surfaces 456 appended OFF', () => {
    const tranche = TRANCHE.flatMap((k) => shadowCompanionEnvNames(k));
    expect(tranche).toEqual([
      'DRIZZLE_SHADOW_CLOSURE_HR_LEDGERS_EMPLOYEE_EXISTENCE',
      'DRIZZLE_SHADOW_CLOSURE_HR_LEDGERS_EMPLOYEE_EXISTENCE_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_HR_LEDGERS_EMPLOYEE_EXISTENCE_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_MARKETING_REMOVE_CONNECTION_PRESENCE',
      'DRIZZLE_SHADOW_CLOSURE_MARKETING_REMOVE_CONNECTION_PRESENCE_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_MARKETING_REMOVE_CONNECTION_PRESENCE_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_ACCOUNTING_GATE',
      'DRIZZLE_SHADOW_CLOSURE_ACCOUNTING_GATE_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_ACCOUNTING_GATE_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_STOCK_GATE',
      'DRIZZLE_SHADOW_CLOSURE_STOCK_GATE_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_STOCK_GATE_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_DISPATCH_CANCEL_EVALUATE',
      'DRIZZLE_SHADOW_CLOSURE_DISPATCH_CANCEL_EVALUATE_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_DISPATCH_CANCEL_EVALUATE_SAMPLE_RATE',
      'DRIZZLE_SHADOW_CLOSURE_NOTIFICATIONS_SEND_LOG',
      'DRIZZLE_SHADOW_CLOSURE_NOTIFICATIONS_SEND_LOG_TENANTS',
      'DRIZZLE_SHADOW_CLOSURE_NOTIFICATIONS_SEND_LOG_SAMPLE_RATE',
    ]);
    expect(allShadowCompanionEnvNames().slice(402, 420)).toEqual(tranche);
    for (const entry of renderPortainerCompanions().slice(402, 420)) {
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

describe('packet59-G service wiring (Prisma live truth)', () => {
  it('hr-ledgers existence OFF/killed/no-tenant: repo never called; ON zero-diff', async () => {
    const make = (shadow: ShadowCompareService) => {
      const svc = new HrLedgersService(
        {
          employee: {
            findFirst: jest.fn(async () => ({ id: 'e1' })),
          },
        } as never,
        undefined,
        flagsOff(),
        shadow,
      );
      const repo = {
        findEmployeeId: jest.fn(async () => ({ id: 'e1' })),
      };
      (svc as never as { employeeExistenceRepo: unknown }).employeeExistenceRepo =
        repo;
      const ensure = (
        svc as never as {
          ensureEmployee: (id: string) => Promise<{ id: string }>;
        }
      ).ensureEmployee.bind(svc);
      return { ensure, repo };
    };
    for (const mode of ['off', 'killed'] as const) {
      const shadow = shadowFor('hr-ledgers.employee-existence', mode);
      const { ensure, repo } = make(shadow);
      await expect(inTenant(() => ensure('e1'))).resolves.toEqual({
        id: 'e1',
      });
      await shadow.drain();
      expect(repo.findEmployeeId).not.toHaveBeenCalled();
      if (mode === 'killed') {
        expect(shadow.killSwitchState().tripped).toBe(true);
      }
    }
    const shadowNoTenant = shadowFor('hr-ledgers.employee-existence', 'on');
    const noTenant = make(shadowNoTenant);
    await noTenant.ensure('e1');
    await shadowNoTenant.drain();
    expect(noTenant.repo.findEmployeeId).not.toHaveBeenCalled();

    const events: unknown[] = [];
    const shadow = shadowFor('hr-ledgers.employee-existence', 'on', (e) =>
      events.push(e),
    );
    const { ensure, repo } = make(shadow);
    await expect(inTenant(() => ensure('e1'))).resolves.toEqual({ id: 'e1' });
    await shadow.drain();
    expect(repo.findEmployeeId).toHaveBeenCalledWith(TENANT, 'e1');
    expect(events).toHaveLength(0);
  });

  it('marketing remove presence ON: presence shape zero-diff, delete Prisma once', async () => {
    const events: unknown[] = [];
    const shadow = shadowFor('marketing.remove-connection-presence', 'on', (e) =>
      events.push(e),
    );
    const del = jest.fn(async () => ({}));
    const svc = new MarketingConnectionsService(
      {
        marketingConnection: {
          findFirst: jest.fn(async () => ({
            id: 'c1',
            accessTokenEnc: 'stored-never-compared',
            refreshTokenEnc: null,
            _count: { adAccounts: 0 },
          })),
          delete: del,
        },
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
        id: 'c1',
        hasAccessToken: true,
        hasRefreshToken: false,
        adAccountCount: 0,
      })),
    };
    (svc as never as { drizzleRemoveConnectionPresence: unknown }).drizzleRemoveConnectionPresence =
      repo;
    await expect(inTenant(() => svc.remove('c1'))).resolves.toEqual({
      success: true,
      deleted: true,
      disconnected: false,
    });
    await shadow.drain();
    expect(repo.findConnectionExistence).toHaveBeenCalledWith(TENANT, 'c1');
    expect(del).toHaveBeenCalledTimes(1);
    expect(events).toHaveLength(0);
  });

  it('accounting gate ON: gate boolean zero-diff', async () => {
    const events: unknown[] = [];
    const shadow = shadowFor('accounting.gate', 'on', (e) => events.push(e));
    const svc = new PaymentJournalService(
      {
        systemSetting: {
          findFirst: jest.fn(async () => ({ value: 'true' })),
        },
      } as never,
      {} as never,
      {} as never,
      undefined,
      flagsOff(),
      shadow,
    );
    const repo = {
      accountingEnabled: jest.fn(async () => true),
    };
    (svc as never as { drizzleJournalRepo: unknown }).drizzleJournalRepo =
      repo;
    await expect(inTenant(() => svc.isEnabled())).resolves.toBe(true);
    await shadow.drain();
    expect(repo.accountingEnabled).toHaveBeenCalledWith(TENANT);
    expect(events).toHaveLength(0);
  });

  it('stock gate ON: gate boolean zero-diff; caller-tx never shadows', async () => {
    const events: unknown[] = [];
    const shadow = shadowFor('stock.gate', 'on', (e) => events.push(e));
    const svc = new StockRouterService(
      {
        systemSetting: {
          findFirst: jest.fn(async () => ({ value: 'true' })),
        },
      } as never,
      undefined,
      flagsOff(),
      shadow,
    );
    const repo = {
      inventoryEnabled: jest.fn(async () => true),
    };
    (svc as never as { drizzleGate: unknown }).drizzleGate = repo;
    await expect(
      inTenant(() => svc.isInventoryManagementEnabled()),
    ).resolves.toBe(true);
    await shadow.drain();
    expect(repo.inventoryEnabled).toHaveBeenCalledWith(TENANT);
    expect(events).toHaveLength(0);

    const tx = {
      systemSetting: {
        findFirst: jest.fn(async () => ({ value: 'false' })),
      },
    };
    await expect(
      inTenant(() => svc.isInventoryManagementEnabled(tx as never)),
    ).resolves.toBe(false);
    await shadow.drain();
    expect(repo.inventoryEnabled).toHaveBeenCalledTimes(1);
  });

  it('dispatch-cancel evaluate ON: dispatch rows zero-diff', async () => {
    const events: unknown[] = [];
    const shadow = shadowFor('dispatch-cancel.evaluate', 'on', (e) =>
      events.push(e),
    );
    const row = {
      id: 'd1',
      courier: 'steadfast',
      status: 'PENDING',
      consignmentId: null,
      trackingCode: null,
      pickedUpAt: null,
      handedOverAt: null,
      deliveredAt: null,
      courierStatus: null,
      courierStatusAt: null,
    };
    const svc = new DispatchCancelService(
      {
        dispatch: { findMany: jest.fn(async () => [row]) },
      } as never,
      undefined,
      flagsOff(),
      shadow,
    );
    const repo = {
      evaluateDispatches: jest.fn(async () => [{ ...row }]),
    };
    (svc as never as { drizzleRepo: unknown }).drizzleRepo = repo;
    const plan = await inTenant(() => svc.evaluateOrder('o1'));
    expect(plan.dispatches).toHaveLength(1);
    expect(plan.dispatches[0].id).toBe('d1');
    await shadow.drain();
    expect(repo.evaluateDispatches).toHaveBeenCalledWith(TENANT, 'o1');
    expect(events).toHaveLength(0);
  });

  it('notifications send-log ON: enabled shape zero-diff, log Prisma once', async () => {
    const events: unknown[] = [];
    const shadow = shadowFor('notifications.send-log', 'on', (e) =>
      events.push(e),
    );
    const create = jest.fn(async () => ({ id: 'l1', status: 'failed' }));
    const svc = new NotificationsService(
      {
        notificationSetting: {
          findFirst: jest.fn(async () => ({
            enabled: false,
            config: { secret: 'stored-never-compared' },
          })),
        },
        notificationLog: { create },
      } as never,
      { send: jest.fn(async () => {}) } as never,
      undefined,
      flagsOff(),
      shadow,
    );
    const repo = {
      findSettingEnabled: jest.fn(async () => ({ enabled: false })),
      createLog: jest.fn(async () => ({ id: 'never' })),
    };
    (svc as never as { drizzleSendLog: unknown }).drizzleSendLog = repo;
    await expect(
      inTenant(() =>
        svc.sendNotification({
          channel: 'email',
          eventType: 'order_created',
          recipient: 'a@example.com',
        } as never),
      ),
    ).resolves.toEqual({ id: 'l1', status: 'failed' });
    await shadow.drain();
    expect(repo.findSettingEnabled).toHaveBeenCalledWith(
      TENANT,
      'email',
      'order_created',
    );
    expect(repo.createLog).not.toHaveBeenCalled();
    expect(create).toHaveBeenCalledTimes(1);
    expect(events).toHaveLength(0);
  });
});
