import { attachSqlFake, installTenantContext } from '../../testing/sql-fake';
installTenantContext();
import { REQUIRES_FEATURE_KEY } from '@ecomate/feature-flags';
import { CourierManagerController } from '../courier-manager.controller';

const createController = () => {
  const prisma = {
    order: { findMany: jest.fn().mockResolvedValue([]) },
  };
  const svc = {
    bulkCreateSteadfastOrders: jest.fn().mockResolvedValue({ results: [] }),
  };
  const db = attachSqlFake(prisma as any);
  const controller = new CourierManagerController(svc as any, {} as any, db, {} as any, { reconcileSteadfastReturn: jest.fn() } as any, undefined, undefined, undefined, db as never);
  return { controller, prisma, svc };
};

describe('CourierManagerController', () => {
  it('has RequiresFeature(admin_courier) metadata', () => {
    const featureKey = Reflect.getMetadata(
      REQUIRES_FEATURE_KEY,
      CourierManagerController,
    );
    expect(featureKey).toBe('admin_courier');
  });

  describe('credentials reveal (2026-10-31)', () => {
    const makeController = (row: any) => {
      const prisma = {
        order: { findMany: jest.fn().mockResolvedValue([]) },
        courierCredentials: {
          findFirst: jest.fn().mockResolvedValue(row),
          findMany: jest.fn().mockResolvedValue(row ? [row] : []),
          create: jest.fn().mockResolvedValue({}),
        },
      };
      const database = {
        withTenant: jest.fn(async (_t: string, fn: any) =>
          fn({
            query: jest.fn(async (sql: string) => {
              if (sql.startsWith('INSERT')) return [];
              if (!row) return [];
              if (sql.includes('fieldsPresent')) {
                return [
                  {
                    id: row.id,
                    courier: row.courier,
                    enabled: row.enabled,
                    mode: row.mode,
                    // Presence computed in SQL from columns + legacy JSON:
                    // apiKey/clientSecret columns, secretKey via JSON.
                    fieldsPresent: ['apiKey', 'secretKey', 'clientSecret'],
                    createdAt: row.createdAt,
                    updatedAt: row.updatedAt,
                  },
                ];
              }
              return [row];
            }),
          }),
        ),
      };
      const controller = new CourierManagerController({} as any, {} as any, attachSqlFake(prisma as any), {} as any, {} as any, undefined, undefined, undefined, database as never);
      return { controller, prisma };
    };

    it('list stays masked while reveal returns stored values (columns win over legacy JSON)', async () => {
      const row = {
        id: 'cc-1',
        courier: 'pathao',
        enabled: true,
        mode: 'production',
        apiKey: 'pk-live',
        secretKey: '',
        username: null,
        password: null,
        clientId: null,
        clientSecret: 'cs-live',
        clientContext: null,
        storeId: null,
        shopId: null,
        webhookSecret: null,
        pathaoIntegrationSecret: null,
        credentials: { secretKey: 'legacy-secret' },
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      const { controller } = makeController(row);

      const [listed] = await controller.listCredentials();
      expect(JSON.stringify(listed)).not.toContain('pk-live');
      expect((listed as any).fieldsPresent).toEqual(
        expect.arrayContaining(['apiKey', 'secretKey', 'clientSecret']),
      );

      const revealed = await controller.revealCredentials('pathao');
      expect(revealed.values.apiKey).toBe('pk-live');
      expect(revealed.values.secretKey).toBe('legacy-secret');
      expect(revealed.values.clientSecret).toBe('cs-live');
    });

    it('reveal 404s for an unconfigured courier', async () => {
      const { controller } = makeController(null);
      await expect(controller.revealCredentials('pathao')).rejects.toThrow(
        /not configured/i,
      );
    });
  });

  describe('steadfast/bulk', () => {
    // The COD amount sent to Steadfast is derived from recorded payments
    // (getCollectableAmount). Without `payments` in the include, the due
    // amount silently falls back to partialAmount / the full total.
    it('loads payments alongside items so the COD amount reflects advances', async () => {
      const { controller, prisma, svc } = createController();
      const orderRow = {
        id: 'ord-1',
        total: 1000,
        customer: { id: 'c1', name: 'Buyer', phone: '01' },
        items: [{ id: 'i1', product: { name: 'Panjabi' } }],
        payments: [{ gatewayCode: 'bkash', amount: 200, status: 'PAID' }],
      };
      prisma.order.findMany.mockResolvedValue([orderRow]);

      await controller.bulkCreateSteadfastOrders({ orderIds: ['ord-1'] });

      expect(prisma.order.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: { in: ['ord-1'] } } }),
      );
      // The pinned SQL load joins/loads Payment rows for the orders and
      // hands them to dispatch, so collectable = total - advances.
      const sql = JSON.stringify((prisma as any).__sqlCalls);
      expect(sql).toContain('Payment');
      const handed = svc.bulkCreateSteadfastOrders.mock.calls[0][0];
      expect(handed).toHaveLength(1);
      expect(handed[0].id).toBe('ord-1');
      expect(handed[0].payments).toHaveLength(1);
      expect(handed[0].payments[0]).toMatchObject({
        gatewayCode: 'bkash',
        status: 'PAID',
      });
      // Decimal wire value: exact text, never float.
      expect(String(handed[0].payments[0].amount)).toBe('200');
    });
  });
});
