import { createHmac } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';

jest.mock('../oauth/marketing-oauth.providers', () => {
  const actual = jest.requireActual('../oauth/marketing-oauth.providers');
  return {
    ...actual,
    exchangeCode: jest.fn(),
    listProviderAdAccounts: jest.fn(),
  };
});
jest.mock(
  '@nestjs/bullmq',
  () => ({ InjectQueue: () => () => undefined }),
  { virtual: true },
);
jest.mock('bullmq', () => ({}), { virtual: true });
jest.mock('../marketing-sync.processor', () => ({
  enqueueMarketingSync: jest.fn(async () => ({})),
}));

// eslint-disable-next-line @typescript-eslint/no-require-imports
const providers = require('../oauth/marketing-oauth.providers');

import { DatabaseService, type DatabaseConfig } from '../../database';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { EncryptionService } from '../../common/utils/encryption';
import { bootGoldenDb, type GoldenDb } from '../../../test/golden/embedded-pg';
import { MarketingPlatformsService } from '../marketing-platforms.service';
import { MarketingOAuthService } from '../oauth/marketing-oauth.service';
import { signMarketingOAuthState } from '../oauth/marketing-oauth-state';
import { MarketingWebhooksController } from '../marketing-webhooks.controller';
import { BkashPgwService } from '../../gateways/bkash-pgw.service';
import { BkashPgwController } from '../../gateways/bkash-pgw.controller';
import { PipraPayService } from '../../gateways/piprapay.service';
import { PipraPayController } from '../../gateways/piprapay.controller';

/**
 * Golden twin-path, packet38-C secret/external (flags OFF in
 * prod): tenant A = Prisma, tenant B = Drizzle
 * ('marketing.oauth-secret' + 'marketing.webhook-secret' +
 * 'gateways.pgw-claim'), tenant C = isolation.
 * OAuth callback/reconnect/available/select/re-enable,
 * webhook verify+HMAC+raw payload, bKash/PipraPay
 * reserve->provider->bind->settle claim + duplicate settle.
 * SENTINEL: plaintext tokens, stored ciphertext, webhook
 * secret and gateway credential secrets must never appear
 * in any result or log.
 *
 * Run: PACKET38C_GOLDEN=1 NODE_OPTIONS=--experimental-vm-modules \
 *   npx jest packet38c-secret-external.golden --runInBand
 */
const describeGolden =
  process.env.PACKET38C_GOLDEN === '1' ? describe : describe.skip;
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_C = '33333333-3333-4333-8333-333333333333';
const SENTINEL = 'SENTINEL-SECRET-38c-do-not-leak';
const TENANT_COL = `"tenant_id" UUID NOT NULL DEFAULT (NULLIF(current_setting('app.tenant_id'::text, true), ''))::uuid`;
const TS = `TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP`;

const SCHEMA_SQL = `
CREATE TYPE "MarketingPlatformSlug" AS ENUM ('facebook','google_ads','tiktok','linkedin');
CREATE TYPE "MarketingConnectionStatus" AS ENUM ('connected','disconnected','expired','error');
CREATE TYPE "PaymentStatus" AS ENUM ('PAYMENT_PENDING','PENDING','PAID','PARTIAL_PAID','PARTIAL_REFUNDED','UNPAID','FAILED','CANCELLED');
CREATE TYPE "PaymentOptionType" AS ENUM ('FULL_PAYMENT','PARTIAL_PAYMENT','CASH_ON_DELIVERY');
CREATE OR REPLACE FUNCTION enforce_tenant_id() RETURNS trigger AS $$
DECLARE ctx text;
BEGIN
  ctx := NULLIF(current_setting('app.tenant_id', true), '');
  IF ctx IS NULL OR ctx = '' THEN RAISE EXCEPTION 'tenant context missing'; END IF;
  NEW.tenant_id := ctx::uuid;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TABLE "MarketingPlatform" (id TEXT NOT NULL PRIMARY KEY, name TEXT NOT NULL,
  slug "MarketingPlatformSlug" NOT NULL UNIQUE, status TEXT NOT NULL DEFAULT 'active',
  "createdAt" ${TS});
CREATE TABLE "MarketingConnection" (${TENANT_COL}, id TEXT NOT NULL PRIMARY KEY,
  "platformId" TEXT NOT NULL, "providerUserId" TEXT, "providerBusinessId" TEXT,
  "accessTokenEnc" TEXT NOT NULL, "refreshTokenEnc" TEXT, "tokenType" TEXT,
  "tokenExpiry" TIMESTAMP(3), status "MarketingConnectionStatus" NOT NULL DEFAULT 'connected',
  "lastSyncAt" TIMESTAMP(3), "lastError" TEXT, "createdAt" ${TS}, "updatedAt" ${TS});
CREATE TABLE "AdAccount" (${TENANT_COL}, id TEXT NOT NULL PRIMARY KEY,
  "connectionId" TEXT NOT NULL, "businessId" TEXT, "providerAccountId" TEXT NOT NULL,
  name TEXT NOT NULL, currency TEXT NOT NULL DEFAULT 'USD', timezone TEXT,
  status TEXT NOT NULL DEFAULT 'ACTIVE', "isActive" BOOLEAN NOT NULL DEFAULT true,
  "defaultPaymentAccountId" TEXT, "lastSyncAt" TIMESTAMP(3), "lastError" TEXT,
  "createdAt" ${TS}, "updatedAt" ${TS}, UNIQUE (tenant_id, "providerAccountId"));
CREATE TABLE "MarketingAuditLog" (${TENANT_COL}, id TEXT NOT NULL PRIMARY KEY,
  action TEXT NOT NULL, "entityType" TEXT NOT NULL, "entityId" TEXT NOT NULL,
  "actorId" TEXT, "actorEmail" TEXT, metadata JSONB DEFAULT '{}', "createdAt" ${TS});
CREATE TABLE "MarketingRawPayload" (${TENANT_COL}, id TEXT NOT NULL PRIMARY KEY,
  provider TEXT NOT NULL DEFAULT '', endpoint TEXT NOT NULL, "objectType" TEXT NOT NULL,
  "objectId" TEXT, "payloadJson" JSONB NOT NULL, "receivedAt" ${TS});
CREATE TABLE "SystemSetting" (${TENANT_COL}, key TEXT NOT NULL, value TEXT NOT NULL,
  "updatedAt" ${TS}, PRIMARY KEY (tenant_id, key));
CREATE TABLE "PaymentGateway" (${TENANT_COL}, id TEXT NOT NULL PRIMARY KEY,
  code TEXT NOT NULL, name TEXT NOT NULL, type TEXT NOT NULL,
  "paymentOptionType" "PaymentOptionType" NOT NULL, enabled BOOLEAN NOT NULL DEFAULT false,
  mode TEXT NOT NULL DEFAULT 'personal', "phoneNumber" TEXT, "accountId" TEXT,
  credentials JSONB DEFAULT '{}', "sortOrder" INT NOT NULL DEFAULT 0,
  "staffAutoVerifiedOverride" BOOLEAN, "editAllowedOverride" BOOLEAN,
  "showOnStorefront" BOOLEAN NOT NULL DEFAULT true, "showOnAdmin" BOOLEAN NOT NULL DEFAULT true,
  "showOnPos" BOOLEAN NOT NULL DEFAULT true, "logoUrl" TEXT,
  "createdAt" ${TS}, "updatedAt" ${TS}, UNIQUE (tenant_id, code));
CREATE TABLE "Order" (${TENANT_COL}, id TEXT NOT NULL PRIMARY KEY,
  "displayId" TEXT NOT NULL, "customerId" TEXT, total DECIMAL(10,2) NOT NULL,
  "guestName" TEXT, "guestPhone" TEXT, "customerEmail" TEXT,
  "customerFirstName" TEXT, "customerLastName" TEXT, "customerPhone" TEXT,
  "paymentStatus" "PaymentStatus" NOT NULL DEFAULT 'PAYMENT_PENDING', "viewToken" TEXT, "updatedAt" TIMESTAMP(3));
CREATE TABLE "Payment" (${TENANT_COL}, id TEXT NOT NULL PRIMARY KEY,
  "orderId" TEXT NOT NULL, "gatewayCode" TEXT NOT NULL, "accountId" TEXT,
  amount DECIMAL(10,2) NOT NULL, "transactionId" TEXT, "providerPaymentId" TEXT,
  screenshot TEXT, account TEXT, "recordedBy" TEXT, "submittedBy" TEXT,
  "recordedAt" ${TS}, status "PaymentStatus" NOT NULL DEFAULT 'PENDING',
  "verifiedBy" TEXT, "verifiedAt" TIMESTAMP(3), "verificationSource" TEXT,
  notes TEXT, "feeAmount" DECIMAL(10,2), "sourceOrderId" TEXT,
  "appliedCreditAmount" DECIMAL(10,2), "sourcePaymentId" TEXT,
  "journalEntryId" TEXT UNIQUE, "reversalJournalEntryId" TEXT UNIQUE,
  "createdAt" ${TS}, UNIQUE (tenant_id, "providerPaymentId"));
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['MarketingConnection','AdAccount','MarketingAuditLog',
    'MarketingRawPayload','SystemSetting','PaymentGateway','Order','Payment'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid) WITH CHECK (tenant_id = (NULLIF(current_setting(''app.tenant_id'', true), ''''))::uuid)', t);
    EXECUTE format('CREATE TRIGGER tenant_id_guard BEFORE INSERT OR UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION enforce_tenant_id()', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO ecomate_app', t);
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE, DELETE ON "MarketingPlatform" TO ecomate_app;
GRANT USAGE ON SCHEMA public TO ecomate_app;
`;

const KEYS = [
  'marketing.oauth-secret',
  'marketing.webhook-secret',
  'gateways.pgw-claim',
];
const flags = (on: boolean) =>
  new ClosureFlagsService({
    env: (on
      ? { DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: KEYS.join(',') }
      : {}) as NodeJS.ProcessEnv,
    registry: Object.fromEntries(
      KEYS.map((k) => [
        k,
        { owner: 'drizzle-migration', description: 't', expiry: 't' },
      ]),
    ) as never,
    auditLog: () => {},
    warnLog: () => {},
  });

let golden: GoldenDb;
let db: DatabaseService;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let prismaA: any;
const pools: Pool[] = [];
const inTenant = <T>(tenantId: string, fn: () => Promise<T>) =>
  runWithTenant({ tenantId, slug: 't' }, fn);
const strip = (v: unknown): unknown =>
  JSON.parse(
    JSON.stringify(v, (k, val) => {
      if (
        k === 'id' ||
        k === 'connectionId' ||
        k === 'pendingId' ||
        k === 'tenantId' ||
        k === 'businessId'
      )
        return val == null ? val : 'ID';
      if (k === 'createdAt' || k === 'updatedAt' || k === 'lastSyncAt')
        return val == null ? val : 'DATE';
      if (typeof val === 'string')
        return val
          .replace(/[0-9a-f]{8}-[0-9a-f-]{27,}/gi, 'UUID')
          .replace(/t=[^&]+/, 't=TOKEN')
          .replace(/orderId=[^&]+/, 'orderId=ID');
      return val;
    }),
  );

describeGolden('packet38-C secret/external golden', () => {
  const logLines: string[] = [];
  let warnSpy: jest.SpyInstance;
  let errorSpy: jest.SpyInstance;
  let logSpy: jest.SpyInstance;
  const fetchCalls: { url: string; secretSent: boolean }[] = [];
  let pipraPaymentId = '';

  beforeAll(async () => {
    process.env.APP_ENCRYPTION_KEY = 'a'.repeat(64);
    process.env.PUBLIC_API_BASE_URL = 'https://api.example.com';
    process.env.OAUTH_STATE_SECRET = 'golden-state-secret';
    warnSpy = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation((...a: unknown[]) => logLines.push(a.join(' ')));
    errorSpy = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation((...a: unknown[]) => logLines.push(a.join(' ')));
    logSpy = jest
      .spyOn(Logger.prototype, 'log')
      .mockImplementation((...a: unknown[]) => logLines.push(a.join(' ')));

    providers.exchangeCode.mockResolvedValue({
      accessToken: SENTINEL,
      refreshToken: SENTINEL + '-refresh',
      providerUserId: 'pu-1',
      providerBusinessId: 'pb-1',
      tokenType: 'long-lived-user',
      expiresIn: 3600,
      advertiserIds: ['act_1', 'act_2'],
    });
    providers.listProviderAdAccounts.mockResolvedValue([
      {
        providerAccountId: 'act_1',
        name: 'Account One',
        currency: 'BDT',
        timezone: 'Asia/Dhaka',
        status: 'ACTIVE',
      },
      {
        providerAccountId: 'act_2',
        name: 'Account Two',
        currency: 'BDT',
        timezone: 'Asia/Dhaka',
        status: 'ACTIVE',
      },
    ]);

    // Provider HTTP stub: records only whether the sentinel was
    // sent to the provider (never its value in results/logs).
    global.fetch = jest.fn(async (url: string, init: any) => {
      const sent = JSON.stringify(init ?? {}).includes(SENTINEL);
      fetchCalls.push({ url: String(url), secretSent: sent });
      const body = init?.body ? JSON.parse(init.body) : {};
      let data: any;
      if (String(url).includes('/token/grant'))
        data = { statusCode: '0000', id_token: 'tok', refresh_token: 'r', expires_in: 3600 };
      else if (String(url).includes('/checkout/create'))
        data = { statusCode: '0000', paymentID: 'bkash-pay-1', bkashURL: 'https://bkash.example/pay' };
      else if (String(url).includes('/checkout/execute'))
        data = {
          statusCode: '0000',
          transactionStatus: 'Completed',
          payerReference: body.paymentID === 'bkash-pay-1' ? pipraPaymentId : '',
          currency: 'BDT',
          amount: '750.00',
          trxID: 'trx-1',
        };
      else if (String(url).includes('checkout/redirect'))
        data = { pp_id: 'pp-1', pp_url: 'https://pipra.example/pay' };
      else if (String(url).includes('verify-payment'))
        data = {
          status: 'completed',
          amount: '750.00',
          currency: 'BDT',
          transaction_id: 'ptrx-1',
          metadata: { payment_id: pipraPaymentId },
        };
      else data = {};
      return { ok: true, json: async () => data };
    }) as never;

    golden = await bootGoldenDb();
    // eslint-disable-next-line no-console
    console.log(
      `[golden-packet38c] mode=${golden.mode} server=${golden.serverVersion}`,
    );
    const owner = new Client({ connectionString: golden.ownerUrl });
    try {
      await owner.connect();
      await owner.query(SCHEMA_SQL);
      // Seed per tenant (owner bypasses RLS; trigger needs GUC,
      // so set it per tenant before inserts).
      for (const tenant of [TENANT_A, TENANT_B]) {
        await owner.query(`SELECT set_config('app.tenant_id', $1, false)`, [
          tenant,
        ]);
        await owner.query(
          `INSERT INTO "SystemSetting" (tenant_id, key, value) VALUES
             ($1, 'marketing_webhook_verify_token', 'verify-me'),
             ($1, 'marketing_webhook_app_secret', $2)`,
          [tenant, SENTINEL],
        );
        await owner.query(
          `INSERT INTO "PaymentGateway"
             (tenant_id, id, code, name, type, "paymentOptionType", enabled, mode, credentials)
           VALUES
             ($1, $2, 'bkash_pgw', 'bKash PGW', 'api', 'FULL_PAYMENT', true, 'sandbox', $3::jsonb),
             ($1, $4, 'piprapay', 'PipraPay', 'api', 'FULL_PAYMENT', true, 'production', $5::jsonb)`,
          [
            tenant,
            `gw-bkash-${tenant.slice(0, 4)}`,
            JSON.stringify({
              appKey: 'ak',
              appSecret: SENTINEL,
              username: 'u',
              password: SENTINEL,
            }),
            `gw-pipra-${tenant.slice(0, 4)}`,
            JSON.stringify({
              baseUrl: 'https://pipra.example',
              apiKey: SENTINEL,
            }),
          ],
        );
        await owner.query(
          `INSERT INTO "Order" (tenant_id, id, "displayId", total, "customerEmail", "guestName", "guestPhone", "viewToken")
           VALUES ($1, $2, 'ORD-1', 1000, 'c@example.com', 'Guest', '01', $3)`,
          [tenant, `order-${tenant.slice(0, 4)}`, `view-${tenant.slice(0, 4)}`],
        );
        await owner.query(
          `INSERT INTO "Order" (tenant_id, id, "displayId", total, "customerEmail", "guestName", "guestPhone", "viewToken")
           VALUES ($1, $2, 'ORD-2', 1000, 'c@example.com', 'Guest', '01', $3)`,
          [tenant, `order2-${tenant.slice(0, 4)}`, `view2-${tenant.slice(0, 4)}`],
        );
        await owner.query(
          `INSERT INTO "Payment" (tenant_id, id, "orderId", "gatewayCode", amount, status)
           VALUES ($1, $2, $3, 'cash', 250, 'PAID')`,
          [
            tenant,
            `pay2-seed-${tenant.slice(0, 4)}`,
            `order2-${tenant.slice(0, 4)}`,
          ],
        );
        await owner.query(
          `INSERT INTO "Payment" (tenant_id, id, "orderId", "gatewayCode", amount, status)
           VALUES ($1, $2, $3, 'cash', 250, 'PAID')`,
          [
            tenant,
            `pay-seed-${tenant.slice(0, 4)}`,
            `order-${tenant.slice(0, 4)}`,
          ],
        );
      }
    } finally {
      await owner.end().catch(() => undefined);
    }
    const config: DatabaseConfig = {
      enabled: true,
      connectionString: golden.appUrl,
      poolMax: 8,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      statementTimeoutMs: 30_000,
      lockTimeoutMs: 15_000,
      idleInTransactionTimeoutMs: 60_000,
      applicationName: 'ecomate-golden-packet38c',
    };
    db = new DatabaseService({ config });
    const pool = new Pool({
      connectionString: golden.appUrl,
      options: `-c app.tenant_id=${TENANT_A}`,
      max: 2,
    });
    pool.on('error', () => undefined);
    pools.push(pool);
    prismaA = new PrismaClient({ adapter: new PrismaPg(pool) });
  }, 120_000);

  afterAll(async () => {
    warnSpy?.mockRestore();
    errorSpy?.mockRestore();
    logSpy?.mockRestore();
    await prismaA?.$disconnect().catch(() => undefined);
    for (const pool of pools) await pool.end().catch(() => undefined);
    await db?.onModuleDestroy();
    await golden?.stop();
  });

  function makeServices(on: boolean) {
    const encryption = new EncryptionService();
    const platforms = new MarketingPlatformsService(
      prismaA,
      on ? db : undefined,
      flags(on),
    );
    const appsClient: any = {
      requireProvider: jest.fn(async () => ({})),
      availability: jest.fn(async () => ({})),
    };
    const entitlements: any = { canUse: () => true };
    const oauth = new MarketingOAuthService(
      prismaA,
      encryption,
      platforms,
      appsClient,
      entitlements,
      on ? db : undefined,
      flags(on),
    );
    const webhook = new MarketingWebhooksController(
      prismaA,
      { add: jest.fn(async () => ({})) } as never,
      on ? db : undefined,
      flags(on),
    );
    const bkashSvc = new BkashPgwService(
      prismaA,
      on ? db : undefined,
      flags(on),
    );
    const bkashCtl = new BkashPgwController(
      bkashSvc,
      prismaA,
      undefined,
      on ? db : undefined,
      flags(on),
    );
    const pipraSvc = new PipraPayService(
      prismaA,
      on ? db : undefined,
      flags(on),
    );
    const pipraCtl = new PipraPayController(
      pipraSvc,
      prismaA,
      undefined,
      on ? db : undefined,
      flags(on),
    );
    return { platforms, oauth, webhook, bkashCtl, pipraCtl };
  }

  async function runOps(on: boolean, tenant: string) {
    const svc = makeServices(on);
    const out: unknown[] = [];
    const orderId = `order-${tenant.slice(0, 4)}`;
    const viewToken = `view-${tenant.slice(0, 4)}`;

    // OAuth callback (creates connection, encrypted tokens).
    const state = signMarketingOAuthState({
      provider: 'facebook',
      tenantId: tenant,
      userId: 'user-1',
    });
    const cb = await svc.oauth.handleCallback('facebook', {
      code: 'code-1',
      state,
    });
    out.push(strip(cb));
    const connectionId = cb.connectionId;

    out.push(
      strip(
        await inTenant(tenant, () =>
          svc.oauth.availableAdAccounts(connectionId),
        ),
      ),
    );
    out.push(
      strip(
        await inTenant(tenant, () =>
          svc.oauth.selectAdAccounts(connectionId, ['act_1', 'act_9'], 'user-1'),
        ),
      ),
    );
    // Re-select same account (connected here -> update branch).
    out.push(
      strip(
        await inTenant(tenant, () =>
          svc.oauth.selectAdAccounts(connectionId, ['act_1'], 'user-1'),
        ),
      ),
    );
    // Reconnect replaces tokens on the same row.
    const state2 = signMarketingOAuthState({
      provider: 'facebook',
      tenantId: tenant,
      userId: 'user-1',
      reconnectConnectionId: connectionId,
    });
    out.push(
      strip(
        await svc.oauth.handleCallback('facebook', {
          code: 'code-2',
          state: state2,
        }),
      ),
    );
    out.push(
      strip(await inTenant(tenant, () => svc.platforms.list())),
    );

    // Webhook verify + signed event + bad signature.
    out.push(
      await inTenant(tenant, () =>
        svc.webhook.verify('subscribe', 'verify-me', 'challenge-1'),
      ),
    );
    const payload = { object: 'ad_account', id: '123' };
    const raw = Buffer.from(JSON.stringify(payload));
    const sig =
      'sha256=' + createHmac('sha256', SENTINEL).update(raw).digest('hex');
    out.push(
      await inTenant(tenant, () =>
        svc.webhook.event(payload, sig, { rawBody: raw }),
      ),
    );
    await expect(
      inTenant(tenant, () =>
        svc.webhook.event(payload, 'sha256=' + '0'.repeat(64), {
          rawBody: raw,
        }),
      ),
    ).rejects.toThrow('Invalid signature');

    // bKash reserve -> provider -> bind -> settle -> duplicate.
    const created = await inTenant(tenant, () =>
      svc.bkashCtl.create({ orderId, token: viewToken }, undefined),
    );
    out.push(strip(created));
    // Capture reserved payment id for payerReference stub.
    const payments = await db.withTenant(tenant, async (tx) =>
      tx.query(
        `SELECT id FROM "Payment" WHERE tenant_id=$1 AND "providerPaymentId"='bkash-pay-1'`,
        [tenant],
      ),
    );
    pipraPaymentId = payments[0].id as string;
    const redirects: string[] = [];
    const res: any = { redirect: (u: string) => redirects.push(u) };
    await inTenant(tenant, () =>
      svc.bkashCtl.callback(
        { paymentID: 'bkash-pay-1', status: 'success' },
        res,
      ),
    );
    await inTenant(tenant, () =>
      svc.bkashCtl.callback(
        { paymentID: 'bkash-pay-1', status: 'success' },
        res,
      ),
    );
    out.push(strip(redirects));

    // PipraPay reserve -> provider -> bind -> webhook settle
    // -> duplicate webhook (exactly-once claim).
    const order2Id = `order2-${tenant.slice(0, 4)}`;
    const view2Token = `view2-${tenant.slice(0, 4)}`;
    out.push(
      strip(
        await inTenant(tenant, () =>
          svc.pipraCtl.create({ orderId: order2Id, token: view2Token }, undefined),
        ),
      ),
    );
    const pipraPayments = await db.withTenant(tenant, async (tx) =>
      tx.query(
        `SELECT id FROM "Payment" WHERE tenant_id=$1 AND "providerPaymentId"='pp-1'`,
        [tenant],
      ),
    );
    pipraPaymentId = pipraPayments[0].id as string;
    out.push(
      await inTenant(tenant, () => svc.pipraCtl.webhook({ pp_id: 'pp-1' })),
    );
    out.push(
      await inTenant(tenant, () => svc.pipraCtl.webhook({ pp_id: 'pp-1' })),
    );
    // Fully-paid refusal identical on both paths.
    await expect(
      inTenant(tenant, () =>
        svc.pipraCtl.create({ orderId, token: viewToken }, undefined),
      ),
    ).rejects.toThrow('Order is already fully paid');

    return { out, connectionId };
  }

  it('twin-path equivalence + sentinel + isolation', async () => {
    const a = await runOps(false, TENANT_A);
    const b = await runOps(true, TENANT_B);
    expect(b.out).toEqual(a.out);

    // Sentinel: no plaintext/ciphertext/secret in results/logs.
    const resultsJson = JSON.stringify([a.out, b.out]);
    expect(resultsJson).not.toContain(SENTINEL);
    expect(logLines.join('\n')).not.toContain(SENTINEL);
    for (const tenant of [TENANT_A, TENANT_B]) {
      const rows = await db.withTenant(tenant, async (tx) =>
        tx.query(
          `SELECT "accessTokenEnc","refreshTokenEnc" FROM "MarketingConnection" WHERE tenant_id=$1`,
          [tenant],
        ),
      );
      expect(rows).toHaveLength(1);
      for (const row of rows)
        for (const v of Object.values(row))
          if (typeof v === 'string' && v.length > 8) {
            expect(resultsJson).not.toContain(v);
            expect(v).not.toContain(SENTINEL); // encrypted at rest
          }
      const pays = await db.withTenant(tenant, async (tx) =>
        tx.query(
          `SELECT status::text AS status, "gatewayCode", amount::text AS amount
             FROM "Payment" WHERE tenant_id=$1 AND "providerPaymentId"='bkash-pay-1'`,
          [tenant],
        ),
      );
      expect(pays).toEqual([
        { status: 'PAID', gatewayCode: 'bkash', amount: '750.00' },
      ]);
      const pipraPays = await db.withTenant(tenant, async (tx) =>
        tx.query(
          `SELECT status::text AS status, "gatewayCode", amount::text AS amount
             FROM "Payment" WHERE tenant_id=$1 AND "providerPaymentId"='pp-1'`,
          [tenant],
        ),
      );
      expect(pipraPays).toEqual([
        { status: 'PAID', gatewayCode: 'piprapay', amount: '750.00' },
      ]);
    }
    // Provider calls did receive the secret (external leg works).
    expect(fetchCalls.some((c) => c.secretSent)).toBe(true);

    // Isolation: tenant C cannot see/touch B connection.
    const svcB = makeServices(true);
    await expect(
      inTenant(TENANT_C, () => svcB.oauth.availableAdAccounts(b.connectionId)),
    ).rejects.toThrow('Connection not found');
    await expect(
      inTenant(TENANT_C, () =>
        svcB.webhook.verify('subscribe', 'verify-me', 'x'),
      ),
    ).rejects.toThrow('Verification failed');
  });
});
