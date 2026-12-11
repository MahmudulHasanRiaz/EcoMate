import { StorefrontMeterController } from './storefront-meter.controller';

const SECRET = 'test-internal-secret';

describe('StorefrontMeterController', () => {
  const OLD_SECRET = process.env.INTERNAL_SHARED_SECRET;

  beforeAll(() => {
    process.env.INTERNAL_SHARED_SECRET = SECRET;
  });

  afterAll(() => {
    if (OLD_SECRET === undefined) delete process.env.INTERNAL_SHARED_SECRET;
    else process.env.INTERNAL_SHARED_SECRET = OLD_SECRET;
  });

  function internalReq() {
    return {
      headers: { 'x-internal-secret': SECRET },
      socket: { remoteAddress: '127.0.0.1' },
    };
  }

  function makeController() {
    const recordBatch = jest.fn();
    const meter = { recordBatch, pendingBuckets: () => 2 } as any;
    return { controller: new StorefrontMeterController(meter), recordBatch };
  }

  it('accepts a render batch from the internal storefront', () => {
    const { controller, recordBatch } = makeController();
    const result = controller.ingest(internalReq(), {
      tenantId: '11111111-1111-4111-8111-111111111111',
      date: '2026-12-01',
      counters: { renders: 42 },
    });
    expect(result).toEqual({ accepted: true, pendingBuckets: 2 });
    expect(recordBatch).toHaveBeenCalledWith(
      '11111111-1111-4111-8111-111111111111',
      { renders: 42 },
      '2026-12-01',
    );
  });

  it('rejects a request without the internal secret', () => {
    const { controller, recordBatch } = makeController();
    expect(() =>
      controller.ingest(
        { headers: {}, socket: { remoteAddress: '127.0.0.1' } },
        {
          tenantId: '11111111-1111-4111-8111-111111111111',
          counters: { renders: 1 },
        },
      ),
    ).toThrow('internal shared secret');
    expect(recordBatch).not.toHaveBeenCalled();
  });

  it('rejects a future-dated batch', () => {
    const { controller, recordBatch } = makeController();
    expect(() =>
      controller.ingest(internalReq(), {
        tenantId: '11111111-1111-4111-8111-111111111111',
        date: '2999-01-01',
        counters: { renders: 1 },
      }),
    ).toThrow('must not be in the future');
    expect(recordBatch).not.toHaveBeenCalled();
  });
});
