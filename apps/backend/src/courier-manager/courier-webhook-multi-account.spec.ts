import { attachSqlFake, installTenantContext } from '../testing/sql-fake';
installTenantContext();
import { UnauthorizedException } from '@nestjs/common';
import * as crypto from 'node:crypto';
import { CourierWebhookController } from './courier-webhook.controller';
import { CourierAccountsService } from './courier-accounts.service';
import { EncryptionService } from '../common/utils/encryption';
import type { FastifyRequest } from 'fastify';

/**
 * F-2 fix (2026-12-10): multi-account webhook secrets for Pathao / RedX /
 * Carrybee. Previously auth read ONLY the legacy CourierCredentials row:
 * a secret living only on a courier account meant UNCONFIGURED
 * (fail-closed rejection), and a second account's distinct secret
 * never validated (echo headers likewise legacy-only). Now every
 * account's encrypted webhookSecret is a candidate (booking account
 * first), then legacy, then (RedX only) the env fallback.
 */
describe('Courier webhook multi-account auth (F-2)', () => {
  const KEY = 'a'.repeat(64);
  let savedKey: string | undefined;
  let savedRedxEnv: string | undefined;

  beforeAll(() => {
    savedKey = process.env.APP_ENCRYPTION_KEY;
    savedRedxEnv = process.env.REDX_WEBHOOK_SECRET;
    process.env.APP_ENCRYPTION_KEY = KEY;
  });
  afterAll(() => {
    if (savedKey === undefined) delete process.env.APP_ENCRYPTION_KEY;
    else process.env.APP_ENCRYPTION_KEY = savedKey;
    if (savedRedxEnv === undefined) delete process.env.REDX_WEBHOOK_SECRET;
    else process.env.REDX_WEBHOOK_SECRET = savedRedxEnv;
  });
  beforeEach(() => {
    delete process.env.REDX_WEBHOOK_SECRET;
  });

  function makeController(opts: {
    accounts?: Array<Record<string, string>>;
    legacy?: Record<string, string> | null;
  }) {
    const encryption = new EncryptionService();
    const accountRows = (opts.accounts ?? []).map((bag, i) => ({
      id: bag.__id ?? `acct-${i + 1}`,
      courier: bag.__courier ?? 'pathao',
      label: `Account ${i + 1}`,
      enabled: true,
      mode: 'production',
      isDefault: i === 0,
      credentialsEnc: encryption.encrypt(
        JSON.stringify(
          Object.fromEntries(
            Object.entries(bag).filter(([k]) => !k.startsWith('__')),
          ),
        ),
      ),
      createdAt: new Date(2026, 0, i + 1),
    }));
    const prisma: any = {
      courierCredentialSet: {
        findMany: jest.fn(async ({ where }: any) =>
          accountRows.filter((r) => r.courier === where.courier),
        ),
      },
      courierCredentials: {
        findFirst: jest.fn().mockResolvedValue(opts.legacy ?? null),
      },
      dispatch: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    const accounts = new CourierAccountsService(attachSqlFake(prisma), encryption, undefined, attachSqlFake(prisma) as never);
    const webhookSvc: any = {
      handleSteadfast: jest.fn().mockResolvedValue({ status: 'success', message: 'ok' }),
      handlePathao: jest.fn().mockResolvedValue({ status: 'success', message: 'ok' }),
      handleRedx: jest.fn().mockResolvedValue({ status: 'success', message: 'ok' }),
      handleCarrybee: jest.fn().mockResolvedValue({ status: 'success', message: 'ok' }),
    };
    const attempts: any = {
      startAttempt: jest.fn().mockResolvedValue({ id: 'att-1', receivedAt: new Date() }),
      completeAttempt: jest.fn().mockResolvedValue(undefined),
      logAttempt: jest.fn().mockResolvedValue('att-1'),
    };
    const controller = new CourierWebhookController(webhookSvc, attachSqlFake(prisma), attempts, undefined, accounts, attachSqlFake(prisma) as never);
    return { controller, prisma, webhookSvc, attempts, accounts };
  }

  function makeReq(
    courier: string,
    headers: Record<string, string> = {},
    opts: { query?: Record<string, string>; rawBody?: string } = {},
  ): FastifyRequest {
    return {
      headers,
      url: `/api/webhooks/courier/${courier}`,
      query: opts.query ?? {},
      ip: '9.9.9.9',
      method: 'POST',
      socket: { remoteAddress: '9.9.9.9' },
      rawBody: opts.rawBody,
    } as unknown as FastifyRequest;
  }

  function makeRes() {
    const res: any = {
      header: jest.fn(),
      status: jest.fn((c: number) => {
        res.statusCode = c;
        return res;
      }),
      statusCode: 200,
    };
    return res;
  }

  describe('CourierAccountsService.webhookSecretCandidates', () => {
    it('returns decrypted account secrets, skipping accounts without one', async () => {
      const { accounts } = makeController({
        accounts: [
          { __courier: 'pathao', webhookSecret: 's1', pathaoIntegrationSecret: 'i1' },
          { __courier: 'pathao', apiKey: 'no-webhook-secret' },
          { __courier: 'pathao', pathaoIntegrationSecret: 'i-only' },
        ],
      });
      await expect(accounts.webhookSecretCandidates('pathao')).resolves.toEqual([
        { accountId: 'acct-1', isDefault: true, webhookSecret: 's1', pathaoIntegrationSecret: 'i1' },
        { accountId: 'acct-3', isDefault: false, pathaoIntegrationSecret: 'i-only' },
      ]);
    });
  });

  describe('Pathao', () => {
    it('second account secret validates and echoes THAT account integration secret', async () => {
      const { controller, webhookSvc } = makeController({
        accounts: [
          { __courier: 'pathao', webhookSecret: 'pathao-secret-1', pathaoIntegrationSecret: 'integration-1' },
          { __courier: 'pathao', webhookSecret: 'pathao-secret-2', pathaoIntegrationSecret: 'integration-2' },
        ],
        legacy: null,
      });
      const res = makeRes();
      await controller.pathao(
        { event: 'order.delivered', consignment_id: 'P-1' },
        makeReq('pathao', { 'x-pathao-signature': 'pathao-secret-2' }),
        res,
      );
      expect(webhookSvc.handlePathao).toHaveBeenCalledTimes(1);
      expect(res.header).toHaveBeenCalledWith(
        'X-Pathao-Merchant-Webhook-Integration-Secret',
        'integration-2',
      );
      expect(res.status).toHaveBeenCalledWith(202);
    });

    it('account-only secret is no longer UNCONFIGURED: wrong secret 401s, no echo', async () => {
      const { controller, webhookSvc } = makeController({
        accounts: [
          { __courier: 'pathao', webhookSecret: 'pathao-secret-1', pathaoIntegrationSecret: 'integration-1' },
        ],
        legacy: null,
      });
      const res = makeRes();
      await expect(
        controller.pathao(
          { event: 'order.delivered' },
          makeReq('pathao', { 'x-pathao-signature': 'forged' }),
          res,
        ),
      ).rejects.toThrow(UnauthorizedException);
      expect(webhookSvc.handlePathao).not.toHaveBeenCalled();
      expect(res.header).not.toHaveBeenCalled();
    });

    it('legacy secret still validates when accounts exist; echo falls back to legacy integration', async () => {
      const { controller } = makeController({
        accounts: [{ __courier: 'pathao', webhookSecret: 'pathao-secret-1' }],
        legacy: { webhookSecret: 'legacy-secret', pathaoIntegrationSecret: 'legacy-integration' },
      });
      const res = makeRes();
      await controller.pathao(
        { event: 'order.delivered' },
        makeReq('pathao', { 'x-pathao-signature': 'legacy-secret' }),
        res,
      );
      expect(res.header).toHaveBeenCalledWith(
        'X-Pathao-Merchant-Webhook-Integration-Secret',
        'legacy-integration',
      );
    });

    it('no secret anywhere FAILS CLOSED: 401, no handler, no echo', async () => {
      const { controller, webhookSvc } = makeController({ accounts: [], legacy: null });
      const res = makeRes();
      await expect(
        controller.pathao(
          { event: 'order.delivered' },
          makeReq('pathao', {}),
          res,
        ),
      ).rejects.toThrow(UnauthorizedException);
      expect(webhookSvc.handlePathao).not.toHaveBeenCalled();
      expect(res.header).not.toHaveBeenCalled();
      expect(res.status).not.toHaveBeenCalledWith(202);
    });
  });

  describe('Carrybee', () => {
    it('second account secret validates and echoes that secret', async () => {
      const { controller, webhookSvc } = makeController({
        accounts: [
          { __courier: 'carrybee', webhookSecret: 'cb-secret-1' },
          { __courier: 'carrybee', webhookSecret: 'cb-secret-2' },
        ],
        legacy: null,
      });
      const res = makeRes();
      await controller.carrybee(
        { event: 'order.delivered', consignment_id: 'CB-1' },
        makeReq('carrybee', { 'x-carrybee-webhook-signature': 'cb-secret-2' }),
        res,
      );
      expect(webhookSvc.handleCarrybee).toHaveBeenCalledTimes(1);
      expect(res.header).toHaveBeenCalledWith(
        'X-CB-Webhook-Integration-Header',
        'cb-secret-2',
      );
    });

    it('both headers must match the SAME account (cross-account pair 401s, no echo)', async () => {
      const { controller, webhookSvc } = makeController({
        accounts: [
          { __courier: 'carrybee', webhookSecret: 'cb-secret-1' },
          { __courier: 'carrybee', webhookSecret: 'cb-secret-2' },
        ],
        legacy: null,
      });
      const res = makeRes();
      await expect(
        controller.carrybee(
          { event: 'order.delivered' },
          makeReq('carrybee', {
            'x-carrybee-webhook-signature': 'cb-secret-1',
            'x-cb-webhook-integration-header': 'cb-secret-2',
          }),
          res,
        ),
      ).rejects.toThrow(UnauthorizedException);
      expect(webhookSvc.handleCarrybee).not.toHaveBeenCalled();
      expect(res.header).not.toHaveBeenCalled();
    });

    it('account-only secret: missing header is MISSING 401, not unconfigured-accept', async () => {
      const { controller } = makeController({
        accounts: [{ __courier: 'carrybee', webhookSecret: 'cb-secret-1' }],
        legacy: null,
      });
      await expect(
        controller.carrybee(
          { event: 'order.delivered' },
          makeReq('carrybee', {}),
          makeRes(),
        ),
      ).rejects.toThrow(UnauthorizedException);
    });
  });

  describe('RedX', () => {
    it('second account token validates via ?token=', async () => {
      const { controller, webhookSvc } = makeController({
        accounts: [
          { __courier: 'redx', webhookSecret: 'redx-secret-1' },
          { __courier: 'redx', webhookSecret: 'redx-secret-2' },
        ],
        legacy: null,
      });
      await controller.redx(
        { tracking_number: 'R-1', status: 'delivered' },
        makeReq('redx', {}, { query: { token: 'redx-secret-2' } }),
      );
      expect(webhookSvc.handleRedx).toHaveBeenCalledTimes(1);
    });

    it('second account secret validates via HMAC header', async () => {
      const rawBody = '{"tracking_number":"R-1","status":"delivered"}';
      const signature = crypto
        .createHmac('sha256', 'redx-secret-2')
        .update(rawBody, 'utf8')
        .digest('hex');
      const { controller, webhookSvc } = makeController({
        accounts: [
          { __courier: 'redx', webhookSecret: 'redx-secret-1' },
          { __courier: 'redx', webhookSecret: 'redx-secret-2' },
        ],
        legacy: null,
      });
      await controller.redx(
        { tracking_number: 'R-1', status: 'delivered' },
        makeReq('redx', { 'x-redx-signature': signature }, { rawBody }),
      );
      expect(webhookSvc.handleRedx).toHaveBeenCalledTimes(1);
    });

    it('env fallback does NOT validate when an account secret exists', async () => {
      process.env.REDX_WEBHOOK_SECRET = 'env-secret';
      const { controller, webhookSvc } = makeController({
        accounts: [{ __courier: 'redx', webhookSecret: 'redx-secret-1' }],
        legacy: null,
      });
      await expect(
        controller.redx(
          { tracking_number: 'R-1', status: 'delivered' },
          makeReq('redx', {}, { query: { token: 'env-secret' } }),
        ),
      ).rejects.toThrow(UnauthorizedException);
      expect(webhookSvc.handleRedx).not.toHaveBeenCalled();
    });

    it('env fallback still validates when nothing is stored (parity)', async () => {
      process.env.REDX_WEBHOOK_SECRET = 'env-secret';
      const { controller, webhookSvc } = makeController({
        accounts: [],
        legacy: null,
      });
      await controller.redx(
        { tracking_number: 'R-1', status: 'delivered' },
        makeReq('redx', {}, { query: { token: 'env-secret' } }),
      );
      expect(webhookSvc.handleRedx).toHaveBeenCalledTimes(1);
    });
  });
});
