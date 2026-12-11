import { ChannelAppsClient } from '../channel-apps.client';

/**
 * Binding-resolve cache (2026-12-10 API-style audit): 60 s positive /
 * 2 s negative, in-flight dedupe, claim/release invalidation — the
 * Node mirror of the Go inbox-intake binding cache.
 */
describe('ChannelAppsClient.resolveBinding cache', () => {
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

  const bound = () =>
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ tenantId: 'tenant-1', connectionId: 'conn-1' }),
    } as Response);
  const unbound = () =>
    fetchMock.mockResolvedValue({ ok: false, status: 404 } as Response);

  it('caches a positive resolve for 60 s, per channel+account', async () => {
    bound();
    const client = new ChannelAppsClient();
    await expect(client.resolveBinding('messenger', 'page-1')).resolves.toEqual(
      { tenantId: 'tenant-1', connectionId: 'conn-1' },
    );
    await expect(client.resolveBinding('messenger', 'page-1')).resolves.toEqual(
      { tenantId: 'tenant-1', connectionId: 'conn-1' },
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // Different account = different key.
    await client.resolveBinding('messenger', 'page-2');
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const realNow = Date.now;
    const t0 = realNow();
    try {
      jest.spyOn(Date, 'now').mockImplementation(() => t0 + 61_000);
      await client.resolveBinding('messenger', 'page-1');
      expect(fetchMock).toHaveBeenCalledTimes(3);
    } finally {
      jest.restoreAllMocks();
    }
  });

  it('caches a negative resolve only 2 s', async () => {
    unbound();
    const client = new ChannelAppsClient();
    await expect(client.resolveBinding('whatsapp', 'phone-1')).resolves.toBeNull();
    await expect(client.resolveBinding('whatsapp', 'phone-1')).resolves.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const realNow = Date.now;
    const t0 = realNow();
    try {
      jest.spyOn(Date, 'now').mockImplementation(() => t0 + 2_100);
      bound();
      await expect(
        client.resolveBinding('whatsapp', 'phone-1'),
      ).resolves.toEqual({ tenantId: 'tenant-1', connectionId: 'conn-1' });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      jest.restoreAllMocks();
    }
  });

  it('dedupes concurrent resolves for one account into one call', async () => {
    bound();
    const client = new ChannelAppsClient();
    const results = await Promise.all([
      client.resolveBinding('instagram', 'ig-1'),
      client.resolveBinding('instagram', 'ig-1'),
      client.resolveBinding('instagram', 'ig-1'),
    ]);
    expect(results).toEqual([
      { tenantId: 'tenant-1', connectionId: 'conn-1' },
      { tenantId: 'tenant-1', connectionId: 'conn-1' },
      { tenantId: 'tenant-1', connectionId: 'conn-1' },
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('claim/release through this client invalidate the cached resolve', async () => {
    bound();
    const client = new ChannelAppsClient();
    await client.resolveBinding('messenger', 'page-1');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await expect(
      client.releaseBinding({
        channel: 'messenger',
        externalAccountId: 'page-1',
        tenantId: 'tenant-1',
      }),
    ).resolves.toBe(true);
    // Next resolve re-asks instead of serving the released binding.
    await client.resolveBinding('messenger', 'page-1');
    expect(fetchMock).toHaveBeenCalledTimes(3);

    await expect(
      client.claimBinding({
        channel: 'messenger',
        externalAccountId: 'page-1',
        tenantId: 'tenant-2',
        connectionId: 'conn-2',
      }),
    ).resolves.toBe(true);
    await client.resolveBinding('messenger', 'page-1');
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });
});
