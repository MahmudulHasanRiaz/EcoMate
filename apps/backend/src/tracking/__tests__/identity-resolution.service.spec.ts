import { attachSqlFake, installTenantContext } from '../../testing/sql-fake';
installTenantContext();
import { IdentityResolutionService } from '../identity-resolution.service';
import { TrackingSettingsService } from '../tracking-settings.service';
import { TrackingNormalizer } from '../tracking.normalizer';

describe('IdentityResolutionService (Wave-2.1 — customer external_id, Candidate B)', () => {
  const findFirst = jest.fn();
  const update = jest.fn();
  // Identity collapse (2026-12-07): the facebook link lives on the
  // central user — resolveFbAccountId calls CentralAuthClient, never
  // the deleted tenant betterAuthAccount table.
  const getCentralLinkedAccount = jest.fn();
  const centralAuth = { getCentralLinkedAccount } as any;
  const prisma = {
    customerProfile: { findFirst, update },
  } as any;
  const settings = { isEnabledOrDefault: jest.fn() } as unknown as TrackingSettingsService;
  const service = new IdentityResolutionService(attachSqlFake(prisma), settings, centralAuth, attachSqlFake(prisma) as never);

  beforeEach(() => {
    jest.clearAllMocks();
    (prisma as any).__sqlClear?.();
    (settings.isEnabledOrDefault as jest.Mock).mockResolvedValue(false);
  });

  describe('ensureForCustomer', () => {
    it('returns the existing external_id when already assigned', async () => {
      findFirst.mockResolvedValue({ externalId: 'ext-1' });
      await expect(service.ensureForCustomer('cust-1')).resolves.toBe('ext-1');
      expect(update).not.toHaveBeenCalled();
    });

    it('lazily assigns a uuid when none exists', async () => {
      findFirst.mockResolvedValue({ id: 'cust-1', externalId: null });
      update.mockImplementation(async ({ data }: any) => ({ externalId: data.externalId }));
      const assigned = await service.ensureForCustomer('cust-1');
      const data = update.mock.calls[0][0].data;
      expect(assigned).toBe(data.externalId);
      expect(data.externalId).toMatch(/^[0-9a-f-]{36}$/i);
    });

    it('returns null for an unknown customer', async () => {
      findFirst.mockResolvedValue(null);
      await expect(service.ensureForCustomer('ghost')).resolves.toBeNull();
    });

    it('absorbs a concurrent P2002 by re-reading the winner', async () => {
      let reads = 0;
      findFirst.mockImplementation(async () =>
        ++reads === 1 ? { id: 'cust-1', externalId: null } : { id: 'cust-1', externalId: 'winner' },
      );
      update.mockRejectedValue({ code: 'P2002' });
      await expect(service.ensureForCustomer('cust-1')).resolves.toBe('winner');
    });
  });

  describe('resolveForOrder (identity-binding at dispatch)', () => {
    it('returns the journey uuid when the flag is off (no customer lookup)', async () => {
      await expect(service.resolveForOrder('cust-1', 'journey')).resolves.toBe('journey');
      expect(findFirst).not.toHaveBeenCalled();
    });

    it('returns the customer external_id when the flag is on and a customer is bound', async () => {
      (settings.isEnabledOrDefault as jest.Mock).mockResolvedValue(true);
      findFirst.mockResolvedValue({ externalId: 'cust-ext' });
      await expect(service.resolveForOrder('cust-1', 'journey')).resolves.toBe('cust-ext');
      expect(findFirst).toHaveBeenCalledWith({
        where: { id: 'cust-1' },
        select: { externalId: true },
      });
    });

    it('falls back to the journey uuid when the flag is on but there is no customerId', async () => {
      (settings.isEnabledOrDefault as jest.Mock).mockResolvedValue(true);
      await expect(service.resolveForOrder(undefined, 'journey')).resolves.toBe('journey');
    });

    it('never resolves to a customer external_id while the flag is off (guest unchanged)', async () => {
      await expect(service.resolveForOrder('cust-1', 'journey')).resolves.toBe('journey');
      expect(findFirst).not.toHaveBeenCalled();
    });
  });

  describe('resolveForShopper (Pixel external_id)', () => {
    it('returns null when the flag is off', async () => {
      await expect(service.resolveForShopper('ba-1')).resolves.toBeNull();
      expect(findFirst).not.toHaveBeenCalled();
    });

    it('returns null when the shopper has no linked CustomerProfile', async () => {
      (settings.isEnabledOrDefault as jest.Mock).mockResolvedValue(true);
      findFirst.mockResolvedValue(null);
      await expect(service.resolveForShopper('ba-1')).resolves.toBeNull();
    });

    it('returns the customer external_id for a linked shopper', async () => {
      (settings.isEnabledOrDefault as jest.Mock).mockResolvedValue(true);
      findFirst.mockResolvedValue({ id: 'cust-9' });
      findFirst.mockResolvedValue({ externalId: 'cust-ext' });
      await expect(service.resolveForShopper('ba-1')).resolves.toBe('cust-ext');
      expect(findFirst).toHaveBeenCalledWith({
        where: { betterAuthUserId: 'ba-1' },
        select: { id: true },
      });
    });
  });

  describe('resolveAdvancedMatching (Wave-2.3 — hashed em/ph for the Pixel)', () => {
    it('returns {} when advanced matching is off (no lookup, no hashes)', async () => {
      await expect(service.resolveAdvancedMatching('ba-1')).resolves.toEqual({});
      expect(findFirst).not.toHaveBeenCalled();
    });

    it('returns {} when the shopper has no linked CustomerProfile', async () => {
      (settings.isEnabledOrDefault as jest.Mock).mockResolvedValue(true);
      findFirst.mockResolvedValue(null);
      await expect(service.resolveAdvancedMatching('ba-1')).resolves.toEqual({});
    });

    it('returns SHA-256 hashed em/ph for a linked profile (email + phone)', async () => {
      (settings.isEnabledOrDefault as jest.Mock).mockResolvedValue(true);
      findFirst.mockResolvedValue({ email: ' Buyer@Example.com ', phone: '01712345678' });
      const result = await service.resolveAdvancedMatching('ba-1');
      expect(result.em).toBeDefined();
      expect(result.ph).toBeDefined();
      expect(result.em).toBe((result.em as string).toLowerCase());
      // Phone hashed to E.164 (BD local → 880…) and SHA-256, matching the
      // server/browser normalizer rules — never a bare local number.
      expect(result.ph).not.toBe('01712345678');
      expect(findFirst).toHaveBeenCalledWith({
        where: { betterAuthUserId: 'ba-1' },
        select: { email: true, phone: true, name: true },
      });
    });

    it('returns hashed fn/ln from the profile name (browser AM agrees with CAPI)', async () => {
      (settings.isEnabledOrDefault as jest.Mock).mockResolvedValue(true);
      findFirst.mockResolvedValue({
        email: null,
        phone: null,
        name: 'Md Rahim Uddin',
      });
      const result = await service.resolveAdvancedMatching('ba-1');
      expect(result.em).toBeUndefined();
      expect(result.ph).toBeUndefined();
      // Exact normalizer agreement — a wrong split or wrong hash fails here.
      const normalizer = new TrackingNormalizer();
      expect(result.fn).toBe(normalizer.hashName('Md Rahim'));
      expect(result.ln).toBe(normalizer.hashName('Uddin'));
    });

    it('returns {} with the flag off even when a profile exists', async () => {
      (settings.isEnabledOrDefault as jest.Mock).mockResolvedValue(false);
      const result = await service.resolveAdvancedMatching('ba-1');
      expect(result).toEqual({});
      expect(findFirst).not.toHaveBeenCalled();
    });

    it('omits fn/ln when the profile has no name', async () => {
      (settings.isEnabledOrDefault as jest.Mock).mockResolvedValue(true);
      findFirst.mockResolvedValue({
        email: 'a@b.c',
        phone: null,
        name: null,
      });
      const result = await service.resolveAdvancedMatching('ba-1');
      expect(result.em).toBeDefined();
      expect(result.fn).toBeUndefined();
      expect(result.ln).toBeUndefined();
    });

    it('omits em when the profile has no email but keeps ph', async () => {
      (settings.isEnabledOrDefault as jest.Mock).mockResolvedValue(true);
      findFirst.mockResolvedValue({ email: null, phone: '01712345678' });
      const result = await service.resolveAdvancedMatching('ba-1');
      expect(result.em).toBeUndefined();
      expect(result.ph).toBeDefined();
    });
  });

  describe('resolveFbLoginIdForShopper (Facebook login id for the browser pipeline)', () => {
    it('returns null when the shopper has no facebook account (any other provider ignored)', async () => {
      getCentralLinkedAccount.mockResolvedValue(null);
      await expect(service.resolveFbLoginIdForShopper('ba-1')).resolves.toBeNull();
      expect(getCentralLinkedAccount).toHaveBeenCalledWith('ba-1', 'facebook');
    });

    it('returns the facebook accountId for a linked shopper (raw, never hashed)', async () => {
      getCentralLinkedAccount.mockResolvedValue('9876543210');
      await expect(service.resolveFbLoginIdForShopper('ba-1')).resolves.toBe(
        '9876543210',
      );
    });

    it('returns null when the shopper is not found at all', async () => {
      getCentralLinkedAccount.mockResolvedValue(null);
      await expect(service.resolveFbLoginIdForShopper('ghost')).resolves.toBeNull();
    });
  });

  describe('resolveFbLoginIdForCustomer (order-bound identity at dispatch)', () => {
    it('returns undefined when there is no customerId (guest order)', async () => {
      await expect(service.resolveFbLoginIdForCustomer(undefined)).resolves.toBeUndefined();
      expect(findFirst).not.toHaveBeenCalled();
    });

    it('returns undefined when the customer has no Better Auth link', async () => {
      findFirst.mockResolvedValue({ betterAuthUserId: null });
      await expect(service.resolveFbLoginIdForCustomer('cust-1')).resolves.toBeUndefined();
      expect(getCentralLinkedAccount).not.toHaveBeenCalled();
    });

    it('resolves the facebook accountId via the profile → central link', async () => {
      findFirst.mockResolvedValue({ betterAuthUserId: 'ba-7' });
      getCentralLinkedAccount.mockResolvedValue('fb-4242');
      await expect(service.resolveFbLoginIdForCustomer('cust-1')).resolves.toBe(
        'fb-4242',
      );
      expect(findFirst).toHaveBeenCalledWith({
        where: { id: 'cust-1' },
        select: { betterAuthUserId: true },
      });
      expect(getCentralLinkedAccount).toHaveBeenCalledWith('ba-7', 'facebook');
    });
  });

  describe('resolveRawCustomerProfile (canonical mirror enrichment)', () => {
    it('returns raw contact fields for a linked profile (hashing happens later)', async () => {
      findFirst.mockResolvedValue({
        email: 'Buyer@Example.com',
        phone: '+8801711111111',
        name: 'Buyer Name',
      });
      await expect(service.resolveRawCustomerProfile('ba-1')).resolves.toEqual({
        email: 'Buyer@Example.com',
        phone: '+8801711111111',
        name: 'Buyer Name',
      });
    });

    it('returns null for unknown users and empty ids (absent stays absent)', async () => {
      findFirst.mockResolvedValue(null);
      await expect(service.resolveRawCustomerProfile('ghost')).resolves.toBeNull();
      await expect(service.resolveRawCustomerProfile('')).resolves.toBeNull();
    });
  });
});