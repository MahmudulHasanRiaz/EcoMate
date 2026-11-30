import { PlatformOAuthProvidersService } from '../platform-oauth-providers.service';

describe('PlatformOAuthProvidersService', () => {
  const OLD_ENV = { ...process.env };
  let fetchMock: jest.Mock;

  beforeEach(() => {
    process.env.PLATFORM_API_URL = 'http://platform.test';
    fetchMock = jest.fn();
    jest.spyOn(global, 'fetch').mockImplementation(fetchMock);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    process.env = { ...OLD_ENV };
  });

  const okProviders = (providers: unknown[]) =>
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ providers, centralAuthHost: 'https://auth.test' }),
    } as Response);

  it('returns [] with no platform env configured (fail-closed)', async () => {
    delete process.env.PLATFORM_API_URL;
    const service = new PlatformOAuthProvidersService();
    await expect(service.getPlatformProviders()).resolves.toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns the platform-configured providers', async () => {
    okProviders(['google']);
    const service = new PlatformOAuthProvidersService();
    await expect(service.getPlatformProviders()).resolves.toEqual(['google']);
    expect(fetchMock).toHaveBeenCalledWith(
      'http://platform.test/public/oauth-providers',
      expect.objectContaining({}),
    );
    // Public endpoint: no service token is sent with the request.
    expect(fetchMock.mock.calls[0][1]).not.toHaveProperty('headers');
  });

  it('returns all three providers when all are configured', async () => {
    okProviders(['google', 'github', 'facebook']);
    const service = new PlatformOAuthProvidersService();
    await expect(service.getPlatformProviders()).resolves.toEqual([
      'google',
      'github',
      'facebook',
    ]);
  });

  it('filters unknown provider ids and dedupes', async () => {
    okProviders(['google', 'apple', 'google', 'x', 42]);
    const service = new PlatformOAuthProvidersService();
    await expect(service.getPlatformProviders()).resolves.toEqual(['google']);
  });

  it('returns [] on non-200, malformed body, and fetch throw (fail-closed)', async () => {
    const service = new PlatformOAuthProvidersService();
    fetchMock.mockResolvedValue({ ok: false, status: 500 } as Response);
    await expect(service.getPlatformProviders()).resolves.toEqual([]);

    const fresh = new PlatformOAuthProvidersService();
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => null,
    } as Response);
    await expect(fresh.getPlatformProviders()).resolves.toEqual([]);

    const malformed = new PlatformOAuthProvidersService();
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ providers: 'google' }),
    } as Response);
    await expect(malformed.getPlatformProviders()).resolves.toEqual([]);

    const throwing = new PlatformOAuthProvidersService();
    fetchMock.mockRejectedValue(new Error('network down'));
    await expect(throwing.getPlatformProviders()).resolves.toEqual([]);
  });

  it('caches for 60 s and refetches after the cache expires', async () => {
    okProviders(['google']);
    const service = new PlatformOAuthProvidersService();
    await service.getPlatformProviders();
    await service.getPlatformProviders();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000);
    await service.getPlatformProviders();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
