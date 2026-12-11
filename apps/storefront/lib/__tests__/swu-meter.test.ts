import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest';
import {
  __resetSwuMeterForTests,
  __setSwuSchedulerForTests,
  dhakaDateString,
  flushSwuBuckets,
  isPageRenderPath,
  pendingSwuRenders,
  recordSwuRender,
} from '@/lib/swu-meter';

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const ORIGINAL_ENV = { ...process.env };

describe('isPageRenderPath (SWU R classifier)', () => {
  it.each(['/','/products','/products/some-slug','/categories','/landing/sale','/checkout','/account','/orders/abc'])(
    'counts %s as a page render',
    (pathname) => {
      expect(isPageRenderPath(pathname)).toBe(true);
    },
  );

  it.each([
    '/api',
    '/api/products',
    '/_next/static/chunk.js',
    '/uploads/photo.jpg',
    '/assets/logo.svg',
    '/sitemap.xml',
    '/robots.txt',
    '/favicon.ico',
    '/manifest.webmanifest',
    '/products/image.jpg',
    '/files/catalog.pdf',
  ])('does NOT count %s as a page render', (pathname) => {
    expect(isPageRenderPath(pathname)).toBe(false);
  });
});

describe('dhakaDateString', () => {
  it('uses the Dhaka calendar day, not UTC', () => {
    // 2026-11-30 19:00 UTC = 2026-12-01 01:00 Dhaka.
    expect(dhakaDateString(new Date('2026-11-30T19:00:00.000Z'))).toBe('2026-12-01');
    // 2026-11-30 17:30 UTC = 2026-11-30 23:30 Dhaka.
    expect(dhakaDateString(new Date('2026-11-30T17:30:00.000Z'))).toBe('2026-11-30');
  });
});

describe('recordSwuRender + flush (SWU R counter)', () => {
  let fetchMock: Mock<typeof fetch>;

  beforeEach(() => {
    process.env = { ...ORIGINAL_ENV };
    process.env.API_URL = 'http://backend.test/api';
    process.env.INTERNAL_SHARED_SECRET = 'test-secret';
    __resetSwuMeterForTests();
    fetchMock = vi.fn<typeof fetch>().mockResolvedValue({ ok: true } as unknown as Response);
    vi.spyOn(globalThis, 'fetch').mockImplementation(fetchMock);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.env = { ...ORIGINAL_ENV };
    __resetSwuMeterForTests();
  });

  it('buckets renders per tenant per Dhaka day', () => {
    recordSwuRender(TENANT_A, '/');
    recordSwuRender(TENANT_A, '/products');
    recordSwuRender(TENANT_B, '/');
    expect(pendingSwuRenders()).toEqual([
      { tenantId: TENANT_A, date: dhakaDateString(), renders: 2 },
      { tenantId: TENANT_B, date: dhakaDateString(), renders: 1 },
    ]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('ignores non-page paths and empty tenant ids', () => {
    recordSwuRender(TENANT_A, '/api/products');
    recordSwuRender(TENANT_A, '/sitemap.xml');
    recordSwuRender('', '/');
    expect(pendingSwuRenders()).toEqual([]);
  });

  it('schedules a flush at 10 pending renders and POSTs one batch per tenant-day', async () => {
    const tasks: Array<() => Promise<void>> = [];
    __setSwuSchedulerForTests((task) => {
      tasks.push(task);
    });
    for (let i = 0; i < 9; i++) recordSwuRender(TENANT_A, '/');
    expect(tasks).toHaveLength(0);
    recordSwuRender(TENANT_A, '/products');
    expect(tasks).toHaveLength(1);
    // Further renders do not schedule a second flush while one is pending.
    recordSwuRender(TENANT_A, '/');
    expect(tasks).toHaveLength(1);

    await tasks[0]();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      'http://backend.test/api/internal/swu-ingest',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          'x-internal-secret': 'test-secret',
        }),
        body: JSON.stringify({
          tenantId: TENANT_A,
          date: dhakaDateString(),
          counters: { renders: 11 },
        }),
      }),
    );
    expect(pendingSwuRenders()).toEqual([]);
  });

  it('re-queues a failed batch instead of dropping it, and never throws', async () => {
    fetchMock.mockRejectedValueOnce(new Error('connect ECONNREFUSED'));
    recordSwuRender(TENANT_A, '/');
    await expect(flushSwuBuckets()).resolves.toBeUndefined();
    expect(pendingSwuRenders()).toEqual([
      { tenantId: TENANT_A, date: dhakaDateString(), renders: 1 },
    ]);
    fetchMock.mockResolvedValueOnce({ ok: true } as unknown as Response);
    await flushSwuBuckets();
    expect(pendingSwuRenders()).toEqual([]);
  });

  it('re-queues a non-2xx batch', async () => {
    fetchMock.mockResolvedValueOnce({ ok: false, status: 500 } as unknown as Response);
    recordSwuRender(TENANT_A, '/');
    await flushSwuBuckets();
    expect(pendingSwuRenders()).toHaveLength(1);
  });

  it('sends nothing when no internal secret is configured', async () => {
    delete process.env.INTERNAL_SHARED_SECRET;
    recordSwuRender(TENANT_A, '/');
    await flushSwuBuckets();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('recordSwuRender never throws', () => {
    expect(() => recordSwuRender(TENANT_A, '')).not.toThrow();
    expect(() => recordSwuRender(TENANT_A, '/products' as never)).not.toThrow();
  });
});
