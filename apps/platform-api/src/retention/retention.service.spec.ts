import { NotFoundException } from '@nestjs/common';
import { RetentionService } from './retention.service';
import { attachSqlFake, withActor, SQL_FAKE_ACTOR } from '../__tests__/sql-fake';

const OLD_ID = '11111111-1111-4111-8111-111111111111';
const LIVE_ID = '22222222-2222-4222-8222-222222222222';
const OLD_DATE = new Date('2024-01-01T00:00:00.000Z');
const NOW = new Date('2026-12-07T00:00:00.000Z');

function buildService(overrides: Record<string, unknown> = {}) {
  const tenantFindUnique = jest.fn(async () => ({
    id: 'tenant-1',
    mediaRetentionDays: null,
    subscription: null,
    planVersion: { limits: { mediaRetentionDays: 90 } },
  }));
  const mediaAssetFindMany = jest.fn(async () => [
    { id: OLD_ID, createdAt: OLD_DATE },
    { id: LIVE_ID, createdAt: OLD_DATE },
  ]);
  const mediaAssetFindUnique = jest.fn(async () => ({ createdAt: OLD_DATE }));
  const mediaDelete = jest.fn(async () => undefined);
  const prisma = {
    tenant: { findUnique: tenantFindUnique },
    mediaAsset: {
      findMany: mediaAssetFindMany,
      findUnique: mediaAssetFindUnique,
    },
    landingContent: { findMany: jest.fn(async () => []) },
    caseStudy: { findMany: jest.fn(async () => []) },
    blogPost: { findMany: jest.fn(async () => []) },
    clientReview: { findMany: jest.fn(async () => []) },
    platformSetting: { findMany: jest.fn(async () => []) },
    platformUser: { findMany: jest.fn(async () => []) },
    ...(overrides as Record<string, unknown>),
  } as any;
  const settings = {
    getRetentionSettings: jest.fn(() => ({
      platformMediaRetentionMonths: 12,
    })),
  } as any;
  const media = { delete: mediaDelete } as any;
  return {
    prisma,
    settings,
    media,
    mediaDelete,
    mediaAssetFindMany,
    mediaAssetFindUnique,
    tenantFindUnique,
    service: withActor(new RetentionService(settings as any, media as any, attachSqlFake(prisma) as any)),
  };
}

describe('RetentionService', () => {
  describe('resolveTenantRetention', () => {
    it('resolves the plan value when no tenant override exists', async () => {
      const { service } = buildService();
      await expect(service.resolveTenantRetention('tenant-1')).resolves.toEqual({
        tenantId: 'tenant-1',
        days: 90,
        source: 'plan',
        tenantOverrideDays: null,
        planDays: 90,
      });
    });

    it('prefers the tenant override and the subscription plan version', async () => {
      const { service, tenantFindUnique } = buildService();
      tenantFindUnique.mockResolvedValue({
        id: 'tenant-1',
        mediaRetentionDays: 180,
        subscription: { planVersion: { limits: { mediaRetentionDays: 90 } } },
        planVersion: { limits: {} },
      });
      await expect(service.resolveTenantRetention('tenant-1')).resolves.toEqual({
        tenantId: 'tenant-1',
        days: 180,
        source: 'tenant-override',
        tenantOverrideDays: 180,
        planDays: 90,
      });
    });

    it('falls back to the 30-day default with no plan and no override', async () => {
      const { service, tenantFindUnique } = buildService();
      tenantFindUnique.mockResolvedValue({
        id: 'tenant-1',
        mediaRetentionDays: null,
        subscription: null,
        planVersion: null,
      });
      await expect(service.resolveTenantRetention('tenant-1')).resolves.toEqual({
        tenantId: 'tenant-1',
        days: 30,
        source: 'default',
        tenantOverrideDays: null,
        planDays: null,
      });
    });

    it('throws NotFoundException for an unknown tenant', async () => {
      const { service, tenantFindUnique } = buildService();
      tenantFindUnique.mockResolvedValue(null);
      await expect(service.resolveTenantRetention('missing')).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });
  });

  describe('runPlatformMediaCleanup', () => {
    it('deletes unreferenced assets older than the months cutoff', async () => {
      const { service, mediaDelete } = buildService();
      const result = await service.runPlatformMediaCleanup(NOW);
      expect(result.deleted).toBe(2);
      expect(result.skippedReferenced).toBe(0);
      expect(result.errors).toBe(0);
      expect(result.retentionMonths).toBe(12);
      expect(mediaDelete).toHaveBeenCalledTimes(2);
      expect(mediaDelete).toHaveBeenCalledWith(OLD_ID, 'retention-cleanup');
    });

    it('skips assets still referenced by live published content', async () => {
      const { service, prisma, mediaDelete } = buildService();
      prisma.landingContent.findMany.mockResolvedValue([
        { value: { image: `/public/media/${LIVE_ID}` } },
      ]);
      const result = await service.runPlatformMediaCleanup(NOW);
      expect(result.deleted).toBe(1);
      expect(result.skippedReferenced).toBe(1);
      expect(mediaDelete).toHaveBeenCalledTimes(1);
      expect(mediaDelete).toHaveBeenCalledWith(OLD_ID, 'retention-cleanup');
    });

    it('re-checks the cutoff before delete and skips a row that is no longer old', async () => {
      const { service, mediaAssetFindUnique, mediaDelete } = buildService();
      mediaAssetFindUnique.mockResolvedValue({
        createdAt: new Date('2026-12-01T00:00:00.000Z'),
      });
      const result = await service.runPlatformMediaCleanup(NOW);
      expect(result.deleted).toBe(0);
      expect(mediaDelete).not.toHaveBeenCalled();
    });

    it('counts a failed delete as an error and continues with the rest', async () => {
      const { service, mediaDelete } = buildService();
      mediaDelete
        .mockRejectedValueOnce(new Error('object store down'))
        .mockResolvedValueOnce(undefined);
      const result = await service.runPlatformMediaCleanup(NOW);
      expect(result.deleted).toBe(1);
      expect(result.errors).toBe(1);
    });

    it('deletes nothing when no asset is past the cutoff', async () => {
      const { service, mediaAssetFindMany, mediaDelete } = buildService();
      mediaAssetFindMany.mockResolvedValue([]);
      const result = await service.runPlatformMediaCleanup(NOW);
      expect(result).toMatchObject({ deleted: 0, skippedReferenced: 0, errors: 0 });
      expect(mediaDelete).not.toHaveBeenCalled();
    });
  });
});
