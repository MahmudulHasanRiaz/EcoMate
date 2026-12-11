import { of, throwError, lastValueFrom } from 'rxjs';
import { StorefrontMeterInterceptor } from './storefront-meter.interceptor';

const SECRET = 'test-internal-secret';
const TENANT = '11111111-1111-4111-8111-111111111111';

function makeContext(request: any, statusCode = 200) {
  return {
    switchToHttp: () => ({
      getRequest: () => request,
      getResponse: () => ({ statusCode }),
    }),
  } as any;
}

function ssrRequest(url: string) {
  return {
    method: 'GET',
    url,
    query: {},
    headers: { 'x-internal-secret': SECRET },
    socket: { remoteAddress: '127.0.0.1' },
    tenantId: TENANT,
  };
}

function browserRequest(url: string) {
  return {
    method: 'GET',
    url,
    query: {},
    headers: { 'user-agent': 'Mozilla/5.0 Chrome/120.0' },
    socket: { remoteAddress: '203.0.113.9' },
    tenantId: TENANT,
  };
}

describe('StorefrontMeterInterceptor', () => {
  const OLD_SECRET = process.env.INTERNAL_SHARED_SECRET;

  beforeAll(() => {
    process.env.INTERNAL_SHARED_SECRET = SECRET;
  });

  afterAll(() => {
    if (OLD_SECRET === undefined) delete process.env.INTERNAL_SHARED_SECRET;
    else process.env.INTERNAL_SHARED_SECRET = OLD_SECRET;
  });

  function makeInterceptor() {
    const record = jest.fn();
    const meter = { record } as any;
    return { interceptor: new StorefrontMeterInterceptor(meter), record };
  }

  it('counts an SSR product fetch as a heavy miss on success', async () => {
    const { interceptor, record } = makeInterceptor();
    const result = await lastValueFrom(
      interceptor.intercept(
        makeContext(ssrRequest('/api/products/slug/cool-shoe')),
        { handle: () => of('ok') } as any,
      ),
    );
    expect(result).toBe('ok');
    expect(record).toHaveBeenCalledWith(TENANT, 'missHeavy', 1);
  });

  it('counts a browser product read as an API call', async () => {
    const { interceptor, record } = makeInterceptor();
    await lastValueFrom(
      interceptor.intercept(makeContext(browserRequest('/api/products')), {
        handle: () => of('ok'),
      } as any),
    );
    expect(record).toHaveBeenCalledWith(TENANT, 'apiCalls', 1);
  });

  it('counts enumeration units from a sitemap list fetch', async () => {
    const { interceptor, record } = makeInterceptor();
    const request = ssrRequest('/api/products');
    request.query = { perPage: '500' };
    await lastValueFrom(
      interceptor.intercept(makeContext(request), {
        handle: () => of('ok'),
      } as any),
    );
    expect(record).toHaveBeenCalledWith(TENANT, 'enumUnits', 5);
  });

  it('does not count a failed handler result', async () => {
    const { interceptor, record } = makeInterceptor();
    await expect(
      lastValueFrom(
        interceptor.intercept(
          makeContext(ssrRequest('/api/products/slug/cool-shoe')),
          {
            handle: () => throwError(() => new Error('boom')),
          } as any,
        ),
      ),
    ).rejects.toThrow('boom');
    expect(record).not.toHaveBeenCalled();
  });

  it('does not count a non-2xx status', async () => {
    const { interceptor, record } = makeInterceptor();
    await lastValueFrom(
      interceptor.intercept(
        makeContext(ssrRequest('/api/products/slug/cool-shoe'), 304),
        { handle: () => of('ok') } as any,
      ),
    );
    expect(record).not.toHaveBeenCalled();
  });

  it('passes through non-storefront requests untouched', async () => {
    const { interceptor, record } = makeInterceptor();
    const result = await lastValueFrom(
      interceptor.intercept(makeContext(ssrRequest('/api/orders')), {
        handle: () => of('ok'),
      } as any),
    );
    expect(result).toBe('ok');
    expect(record).not.toHaveBeenCalled();
  });

  it('passes through when there is no tenant (unresolvable host)', async () => {
    const { interceptor, record } = makeInterceptor();
    const request = ssrRequest('/api/products');
    delete (request as any).tenantId;
    const result = await lastValueFrom(
      interceptor.intercept(makeContext(request), {
        handle: () => of('ok'),
      } as any),
    );
    expect(result).toBe('ok');
    expect(record).not.toHaveBeenCalled();
  });

  it('never breaks the response when recording throws', async () => {
    const { interceptor, record } = makeInterceptor();
    record.mockImplementation(() => {
      throw new Error('meter down');
    });
    const result = await lastValueFrom(
      interceptor.intercept(
        makeContext(ssrRequest('/api/products/slug/cool-shoe')),
        { handle: () => of('ok') } as any,
      ),
    );
    expect(result).toBe('ok');
  });
});
