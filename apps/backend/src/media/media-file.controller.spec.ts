import { attachSqlFake, installTenantContext } from '../testing/sql-fake';
installTenantContext();
import { NotFoundException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Readable } from 'stream';
import { IS_PUBLIC_KEY } from '../common/decorators/public.decorator';
import { StorageService } from '../storage/storage.service';
import { SKIP_SUBSCRIPTION_KEY } from '../tenancy/skip-subscription.decorator';
import { SKIP_TENANT_KEY } from '../tenancy/skip-tenant.decorator';
import { getTenantContext } from '../tenancy/tenant-context';
import { TenantGuard } from '../tenancy/tenant.guard';
import { MediaFileController } from './media-file.controller';

/**
 * Live 2026-12-16: Meta's anonymous fetch of a staff-sent inbox
 * image hit the central api host (no tenant resolves there) and the
 * global TenantGuard returned 403 TENANT_CONTEXT_REQUIRED before
 * the @Public delivery controller ran. These tests pin the fix:
 * the route opts out of tenant/subscription guards, anonymous
 * inbox capability URLs serve, and sensitive categories still deny.
 */
describe('MediaFileController anonymous provider fetch', () => {
  const TENANT_ID = 'dab0f4c2-3580-4733-9fc5-0729ed44b4a9';

  it('serve() is Public + SkipTenant + SkipSubscription, so TenantGuard passes with no tenant context', () => {
    const reflector = new Reflector();
    const handler = MediaFileController.prototype.serve;
    expect(
      reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
        handler,
        MediaFileController,
      ]),
    ).toBe(true);
    expect(
      reflector.getAllAndOverride<boolean>(SKIP_TENANT_KEY, [
        handler,
        MediaFileController,
      ]),
    ).toBe(true);
    expect(
      reflector.getAllAndOverride<boolean>(SKIP_SUBSCRIPTION_KEY, [
        handler,
        MediaFileController,
      ]),
    ).toBe(true);

    const guard = new TenantGuard(reflector);
    const context = {
      getHandler: () => handler,
      getClass: () => MediaFileController,
    } as never;
    expect(getTenantContext()).toBeUndefined();
    expect(guard.canActivate(context)).toBe(true);
  });

  const storageWithLocalFile = () => {
    const service = new StorageService(attachSqlFake({
      systemSetting: { findMany: jest.fn().mockResolvedValue([]) },
    } as never), undefined, attachSqlFake({
      systemSetting: { findMany: jest.fn().mockResolvedValue([]) },
    } as never) as never);
    const seenTenantIds: Array<string | undefined> = [];
    (service as never as { readStream: unknown }).readStream = jest
      .fn()
      .mockImplementation(async () => {
        seenTenantIds.push(getTenantContext()?.tenantId);
        return Readable.from([Buffer.from('jpeg-bytes')]);
      });
    return { service, seenTenantIds };
  };

  it('anonymous inbox attachment fetch resolves to the image stream under the key tenant', async () => {
    const { service, seenTenantIds } = storageWithLocalFile();
    const result = await service.resolveFileDelivery({
      key: `tenants/${TENANT_ID}/inbox/images/photo.jpg`,
    });
    expect(result.kind).toBe('stream');
    if (result.kind === 'stream') {
      expect(result.contentType).toBe('image/jpeg');
    }
    // Delivery ran scoped to the owning tenant named by the key, so
    // own-storage config/RLS resolve as on the tenant host.
    expect(seenTenantIds).toEqual([TENANT_ID]);
    expect(getTenantContext()).toBeUndefined();
  });

  it('anonymous sensitive-category fetch is denied (404, no oracle)', async () => {
    const { service } = storageWithLocalFile();
    for (const category of ['courier-settlement', 'cvs', 'backups']) {
      await expect(
        service.resolveFileDelivery({
          key: `tenants/${TENANT_ID}/${category}/secret.pdf`,
        }),
      ).rejects.toBeInstanceOf(NotFoundException);
    }
  });
});
