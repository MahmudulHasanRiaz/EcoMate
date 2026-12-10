import {
  CorrelationIdMiddleware,
  correlationHeaders,
  correlationIdStorage,
  inboundCorrelationId,
} from './correlation-id.middleware';

describe('correlation propagation (backend)', () => {
  it('middleware adopts a valid inbound x-correlation-id and echoes it', () => {
    const middleware = new CorrelationIdMiddleware();
    const headers: Record<string, string> = {};
    let seen: string | undefined;
    middleware.use(
      { headers: { 'x-correlation-id': 'corr-abc-1' } } as any,
      { setHeader: (k: string, v: string) => { headers[k] = v; } } as any,
      () => { seen = correlationIdStorage.getStore(); },
    );
    expect(seen).toBe('corr-abc-1');
    expect(headers['x-correlation-id']).toBe('corr-abc-1');
  });

  it('middleware replaces an invalid/oversized inbound id with a UUID', () => {
    const middleware = new CorrelationIdMiddleware();
    let seen: string | undefined;
    middleware.use(
      { headers: { 'x-correlation-id': 'bad id with spaces\n' } } as any,
      { setHeader: jest.fn() } as any,
      () => { seen = correlationIdStorage.getStore(); },
    );
    expect(seen).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('correlationHeaders carries the ambient id, empty outside a request', () => {
    expect(correlationHeaders()).toEqual({});
    correlationIdStorage.run('corr-xyz', () => {
      expect(correlationHeaders()).toEqual({ 'x-correlation-id': 'corr-xyz' });
    });
  });

  it('inboundCorrelationId prefers x-correlation-id over x-request-id', () => {
    expect(
      inboundCorrelationId({
        'x-correlation-id': 'corr-1',
        'x-request-id': 'req-1',
      }),
    ).toBe('corr-1');
    expect(inboundCorrelationId({ 'x-request-id': 'req-1' })).toBe('req-1');
    expect(inboundCorrelationId({})).toBeUndefined();
    expect(inboundCorrelationId(undefined)).toBeUndefined();
  });
});
