import { resolveChangePlanRow } from './change-plan-row';

describe('resolveChangePlanRow (P9-C batch-B interface)', () => {
  it('fails closed when TenantsService has no changePlanRow yet', () => {
    expect(() => resolveChangePlanRow({ changePlan: jest.fn() })).toThrow(
      'changePlanRow(tx) is not available',
    );
    expect(() => resolveChangePlanRow(null)).toThrow(
      'changePlanRow(tx) is not available',
    );
  });

  it('binds changePlanRow/prepareChangePlanRow to the service', async () => {
    const service = {
      marker: 'tenants',
      async changePlanRow(this: { marker: string }) {
        return { marker: this.marker };
      },
      async prepareChangePlanRow(this: { marker: string }) {
        return this.marker;
      },
    };
    const provider = resolveChangePlanRow(service);
    await expect(
      provider.changePlanRow({} as never, 't1', { planVersionId: 'pv1' }),
    ).resolves.toEqual({ marker: 'tenants' });
    await expect(
      provider.prepareChangePlanRow!('t1', { planVersionId: 'pv1' }),
    ).resolves.toBe('tenants');
  });

  it('prepare leg is optional', () => {
    const provider = resolveChangePlanRow({
      changePlanRow: jest.fn(async () => ({})),
    });
    expect(provider.prepareChangePlanRow).toBeUndefined();
  });
});
