import {
  TenantNotReadyError,
  TenantWarmupService,
} from './tenant-warmup.service';

const HOST = 'acme.ecomate.bd';

function res(status: number, body = '', location?: string) {
  return {
    status,
    text: async () => body,
    headers: {
      get: (name: string) =>
        name.toLowerCase() === 'location' ? (location ?? null) : null,
    },
  } as unknown as Response;
}

function okFetch(calls: string[]) {
  return jest.fn(async (url: string) => {
    calls.push(url);
    if (url.includes('/api/tenants/resolve')) {
      return res(
        200,
        JSON.stringify({ slug: 'acme', canonicalHost: HOST }),
      );
    }
    if (url.endsWith('/admin/')) {
      return res(200, '<html><script src="/admin/assets/app.js"></script>');
    }
    if (url.endsWith('.js') || url.endsWith('.css')) return res(200, 'x');
    return res(200, '<html><link href="/_next/static/app.css"></html>');
  }) as unknown as typeof fetch;
}

const noSleep = async () => undefined;

describe('TenantWarmupService', () => {
  const OLD_ENV = { ...process.env };
  afterEach(() => {
    process.env = { ...OLD_ENV };
  });

  it('warms resolve + storefront + admin + assets, then a second pass, with timing', async () => {
    const calls: string[] = [];
    const service = new TenantWarmupService();
    const result = await service.probeTenantReady(HOST, {
      fetchFn: okFetch(calls),
      sleep: noSleep,
    });
    expect(result.ready).toBe(true);
    expect(result.skipped).toBe(false);
    expect(result.attempts).toBe(1);
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
    // Pass 1: resolve, /, /admin/, 2 assets. Pass 2: resolve, /, /admin/.
    expect(calls).toHaveLength(8);
    expect(result.checks.every((c) => c.status === 200)).toBe(true);
    expect(result.checks.map((c) => c.path)).toContain(
      '/admin/assets/app.js',
    );
  });

  it('does NOT count a registry 403 / 404 shell as ready (old probe did)', async () => {
    const fetchFn = jest.fn(async (url: string) =>
      url.includes('/api/tenants/resolve')
        ? res(404, 'Unknown host')
        : res(403, 'Forbidden'),
    ) as unknown as typeof fetch;
    const service = new TenantWarmupService();
    await expect(
      service.probeTenantReady(HOST, {
        fetchFn,
        sleep: noSleep,
        windowMs: 30,
        retryMs: 1,
      }),
    ).rejects.toMatchObject({ code: 'TENANT_NOT_READY' });
  });

  it('retries until the registry propagates, then succeeds', async () => {
    let resolveCalls = 0;
    const calls: string[] = [];
    const inner = okFetch(calls);
    const fetchFn = jest.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('/api/tenants/resolve')) {
        resolveCalls += 1;
        if (resolveCalls === 1) return res(404, 'Unknown host');
      }
      return inner(url, init);
    }) as unknown as typeof fetch;
    const service = new TenantWarmupService();
    const result = await service.probeTenantReady(HOST, {
      fetchFn,
      sleep: noSleep,
      windowMs: 5_000,
      retryMs: 1,
    });
    expect(result.ready).toBe(true);
    expect(result.attempts).toBe(2);
  });

  it('accepts the explicit PAYMENT_PENDING gate, rejects a bare 403 storefront', async () => {
    const gated = jest.fn(async (url: string) => {
      if (url.includes('/api/tenants/resolve')) {
        return res(200, JSON.stringify({ slug: 'acme', canonicalHost: HOST }));
      }
      if (url.endsWith('/admin/')) return res(200, '<html>admin</html>');
      return res(403, '{"code":"PAYMENT_PENDING"}');
    }) as unknown as typeof fetch;
    const service = new TenantWarmupService();
    await expect(
      service.probeTenantReady(HOST, { fetchFn: gated, sleep: noSleep }),
    ).resolves.toMatchObject({ ready: true });

    const bare = jest.fn(async (url: string) => {
      if (url.includes('/api/tenants/resolve')) {
        return res(200, JSON.stringify({ slug: 'acme', canonicalHost: HOST }));
      }
      if (url.endsWith('/admin/')) return res(200, '<html>admin</html>');
      return res(403, 'Forbidden');
    }) as unknown as typeof fetch;
    await expect(
      service.probeTenantReady(HOST, {
        fetchFn: bare,
        sleep: noSleep,
        windowMs: 30,
        retryMs: 1,
      }),
    ).rejects.toBeInstanceOf(TenantNotReadyError);
  });

  it('accepts an /admin login redirect, rejects a redirect off /admin', async () => {
    const mk = (location: string) =>
      jest.fn(async (url: string) => {
        if (url.includes('/api/tenants/resolve')) {
          return res(
            200,
            JSON.stringify({ slug: 'acme', canonicalHost: HOST }),
          );
        }
        if (url.endsWith('/admin/')) return res(302, '', location);
        return res(200, '<html>store</html>');
      }) as unknown as typeof fetch;
    const service = new TenantWarmupService();
    await expect(
      service.probeTenantReady(HOST, {
        fetchFn: mk('/admin/login'),
        sleep: noSleep,
      }),
    ).resolves.toMatchObject({ ready: true });
    await expect(
      service.probeTenantReady(HOST, {
        fetchFn: mk('/'),
        sleep: noSleep,
        windowMs: 30,
        retryMs: 1,
      }),
    ).rejects.toMatchObject({ code: 'TENANT_NOT_READY' });
  });

  it('fails when a referenced asset 404s (broken bundle is not ready)', async () => {
    const fetchFn = jest.fn(async (url: string) => {
      if (url.includes('/api/tenants/resolve')) {
        return res(200, JSON.stringify({ slug: 'acme', canonicalHost: HOST }));
      }
      if (url.endsWith('.js')) return res(404, 'nope');
      if (url.endsWith('/admin/')) {
        return res(200, '<script src="/admin/assets/app.js"></script>');
      }
      return res(200, '<html>store</html>');
    }) as unknown as typeof fetch;
    const service = new TenantWarmupService();
    await expect(
      service.probeTenantReady(HOST, {
        fetchFn,
        sleep: noSleep,
        windowMs: 30,
        retryMs: 1,
      }),
    ).rejects.toMatchObject({ code: 'TENANT_NOT_READY' });
  });

  it('PROVISIONING_READY_PROBE=off skips loudly (skipped=true, no fetch)', async () => {
    process.env.PROVISIONING_READY_PROBE = 'off';
    const fetchFn = jest.fn() as unknown as typeof fetch;
    const service = new TenantWarmupService();
    const result = await service.probeTenantReady(HOST, { fetchFn });
    expect(result).toMatchObject({ ready: true, skipped: true });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('warmTenantBySlug never throws (payment approval must not fail on warm-up)', async () => {
    const service = new TenantWarmupService({
      canonicalHost: (slug: string) => `${slug}.ecomate.bd`,
    } as never);
    const fetchFn = jest.fn(async () => {
      throw new Error('DNS down');
    }) as unknown as typeof fetch;
    const result = await service.warmTenantBySlug('acme', {
      fetchFn,
      sleep: noSleep,
      windowMs: 30,
      retryMs: 1,
    });
    expect(result.ready).toBe(false);
    expect(result.host).toBe(HOST);
    expect(result.error).toContain('DNS down');
  });
});
