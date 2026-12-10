import { SmsAvailabilityService } from '../sms-availability.service';
import { runWithTenant } from '../../tenancy/tenant-context';

const TENANT_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_TENANT_ID = '22222222-2222-4222-8222-222222222222';

describe('SmsAvailabilityService', () => {
  const OLD_ENV = { ...process.env };
  let fetchMock: jest.Mock;

  beforeEach(() => {
    process.env.PLATFORM_API_URL = 'http://platform.test';
    process.env.INTERNAL_SERVICE_SECRET = 'secret';
    fetchMock = jest.fn();
    jest.spyOn(global, 'fetch').mockImplementation(fetchMock);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    process.env = { ...OLD_ENV };
  });

  const okAvailable = (available: boolean) =>
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ gatewayConfigured: true, balance: 10, available }),
    } as Response);

  it('returns false with no tenant context (fail-closed)', async () => {
    const service = new SmsAvailabilityService();
    await expect(service.isSmsAvailable()).resolves.toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns false when the platform env is not configured', async () => {
    delete process.env.PLATFORM_API_URL;
    const service = new SmsAvailabilityService();
    await expect(
      runWithTenant({ tenantId: TENANT_ID }, () => service.isSmsAvailable()),
    ).resolves.toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns true when the platform says available', async () => {
    okAvailable(true);
    const service = new SmsAvailabilityService();
    await expect(
      runWithTenant({ tenantId: TENANT_ID }, () => service.isSmsAvailable()),
    ).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledWith(
      `http://platform.test/internal/sms-availability?tenantId=${TENANT_ID}`,
      expect.objectContaining({
        headers: { 'x-platform-service-token': 'secret' },
      }),
    );
  });

  it('returns false when the platform says unavailable', async () => {
    okAvailable(false);
    const service = new SmsAvailabilityService();
    await expect(
      runWithTenant({ tenantId: TENANT_ID }, () => service.isSmsAvailable()),
    ).resolves.toBe(false);
  });

  it('returns false on non-200, malformed body, and fetch throw (fail-closed)', async () => {
    const service = new SmsAvailabilityService();
    fetchMock.mockResolvedValue({ ok: false, status: 500 } as Response);
    await expect(
      runWithTenant({ tenantId: TENANT_ID }, () => service.isSmsAvailable()),
    ).resolves.toBe(false);

    const fresh = new SmsAvailabilityService();
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => null,
    } as Response);
    await expect(
      runWithTenant({ tenantId: TENANT_ID }, () => fresh.isSmsAvailable()),
    ).resolves.toBe(false);

    const throwing = new SmsAvailabilityService();
    fetchMock.mockRejectedValue(new Error('network down'));
    await expect(
      runWithTenant({ tenantId: TENANT_ID }, () => throwing.isSmsAvailable()),
    ).resolves.toBe(false);
  });

  it('caches per tenant for 60 s and refetches for another tenant', async () => {
    okAvailable(true);
    const service = new SmsAvailabilityService();
    await runWithTenant({ tenantId: TENANT_ID }, () =>
      service.isSmsAvailable(),
    );
    await runWithTenant({ tenantId: TENANT_ID }, () =>
      service.isSmsAvailable(),
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await runWithTenant({ tenantId: OTHER_TENANT_ID }, () =>
      service.isSmsAvailable(),
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // Alternating back must still hit the first tenant's entry — the
    // old single-slot cache evicted it, so this used to refetch.
    await runWithTenant({ tenantId: TENANT_ID }, () =>
      service.isSmsAvailable(),
    );
    await runWithTenant({ tenantId: OTHER_TENANT_ID }, () =>
      service.isSmsAvailable(),
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('dedupes concurrent misses for one tenant into one platform call', async () => {
    okAvailable(true);
    const service = new SmsAvailabilityService();
    const results = await runWithTenant({ tenantId: TENANT_ID }, () =>
      Promise.all([
        service.isSmsAvailable(),
        service.isSmsAvailable(),
        service.isSmsAvailable(),
      ]),
    );
    expect(results).toEqual([true, true, true]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
