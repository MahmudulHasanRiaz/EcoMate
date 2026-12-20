import { attachSqlFake, installTenantContext } from '../testing/sql-fake';
installTenantContext();
/**
 * Reconnect gating parity with connect(): the per-provider entitlement
 * and the read-only workspace gate apply to StoresService.reconnect,
 * with NO per-provider limit check (reconnect reuses the retained row,
 * so it never consumes a new slot). The controller route carries the
 * same @BillingArea('admin_writes') as connect.
 */
import { ForbiddenException } from '@nestjs/common';
import { StoresService } from './stores.service';
import { StoresController } from './stores.controller';
import { BILLING_AREA_KEY } from '../tenancy/billing-area.decorator';

function build(entitlements: any) {
  const prisma: any = {
    store: {
      findUnique: jest.fn(async () => ({
        id: 'store-1',
        kind: 'WOOCOMMERCE',
        status: 'DISCONNECTED',
        settings: {},
      })),
      update: jest.fn(async ({ data }: any) => ({ id: 'store-1', kind: 'WOOCOMMERCE', ...data })),
    },
    storeCredential: {
      findFirst: jest.fn(async () => ({
        id: 'cred-0',
        credentialsEnc: `enc:${JSON.stringify({ consumerKey: 'k1', webhookSecret: 'wh' })}`,
      })),
      create: jest.fn(async ({ data }: any) => ({ id: 'cred-1', ...data })),
    },
  };
  const encryption: any = {
    encrypt: jest.fn((s: string) => `enc:${s}`),
    decrypt: jest.fn((s: string) => String(s).replace(/^enc:/, '')),
  };
  const registry: any = { providerFor: jest.fn(() => ({})) };
  const limits: any = { assertWithinLimit: jest.fn(async () => undefined) };
  const svc = new StoresService(encryption as any, registry as any, undefined, undefined, limits as any, undefined, entitlements as any, undefined, attachSqlFake(prisma) as never);
  return { svc, prisma, limits };
}

const DTO = { credentials: { consumerKey: 'k2', consumerSecret: 's2' } } as any;

describe('StoresService.reconnect gating', () => {
  it('refuses when the plan lacks the provider feature (no credential write)', async () => {
    const { svc, prisma, limits } = build({
      canUse: jest.fn(() => false),
      isReadOnly: jest.fn(() => false),
    });
    await expect(svc.reconnect('store-1', DTO)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(prisma.storeCredential.create).not.toHaveBeenCalled();
    expect(prisma.store.update).not.toHaveBeenCalled();
    expect(limits.assertWithinLimit).not.toHaveBeenCalled();
  });

  it('refuses in a read-only workspace (no credential write)', async () => {
    const { svc, prisma, limits } = build({
      canUse: jest.fn(() => true),
      isReadOnly: jest.fn(() => true),
    });
    await expect(svc.reconnect('store-1', DTO)).rejects.toThrow(
      'This workspace is read-only',
    );
    expect(prisma.storeCredential.create).not.toHaveBeenCalled();
    expect(limits.assertWithinLimit).not.toHaveBeenCalled();
  });

  it('entitled + writable reconnects WITHOUT a limit check', async () => {
    const canUse = jest.fn(() => true);
    const { svc, prisma, limits } = build({
      canUse,
      isReadOnly: jest.fn(() => false),
    });
    const out: any = await svc.reconnect('store-1', DTO);
    expect(out.status).toBe('PENDING');
    expect(canUse).toHaveBeenCalledWith('admin_woocommerce_stores');
    expect(limits.assertWithinLimit).not.toHaveBeenCalled();
    expect(prisma.storeCredential.create).toHaveBeenCalledTimes(1);
  });
});

describe('StoresController.reconnect BillingArea parity', () => {
  it("carries @BillingArea('admin_writes') like connect", () => {
    const areas = Reflect.getMetadata(
      BILLING_AREA_KEY,
      StoresController.prototype.reconnect,
    );
    expect(areas).toEqual(['admin_writes']);
    const createAreas = Reflect.getMetadata(
      BILLING_AREA_KEY,
      StoresController.prototype.create,
    );
    expect(createAreas).toEqual(['admin_writes']);
  });
});

describe('StoresService.rotateCredentials gating (manual re-auth parity)', () => {
  it('refuses when the plan lacks the provider feature (no credential write)', async () => {
    const { svc, prisma } = build({
      canUse: jest.fn(() => false),
      isReadOnly: jest.fn(() => false),
    });
    await expect(svc.rotateCredentials('store-1', DTO)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(prisma.storeCredential.create).not.toHaveBeenCalled();
  });

  it('refuses in a read-only workspace (no credential write)', async () => {
    const { svc, prisma } = build({
      canUse: jest.fn(() => true),
      isReadOnly: jest.fn(() => true),
    });
    await expect(svc.rotateCredentials('store-1', DTO)).rejects.toThrow(
      'This workspace is read-only',
    );
    expect(prisma.storeCredential.create).not.toHaveBeenCalled();
  });

  it('entitled + writable rotation still succeeds without echoing secrets', async () => {
    const { svc, prisma } = build({
      canUse: jest.fn(() => true),
      isReadOnly: jest.fn(() => false),
    });
    const out: any = await svc.rotateCredentials('store-1', DTO);
    expect(out.storeId).toBe('store-1');
    expect(JSON.stringify(out)).not.toContain('s2');
    expect(prisma.storeCredential.create).toHaveBeenCalledTimes(1);
  });

  it("rotate route carries @BillingArea('admin_writes') like reconnect", () => {
    const areas = Reflect.getMetadata(
      BILLING_AREA_KEY,
      StoresController.prototype.rotateCredentials,
    );
    expect(areas).toEqual(['admin_writes']);
  });
});
