import { BasketController } from './basket.controller';

const USER = { id: '22222222-2222-4222-8222-222222222222', role: 'SUPERADMIN' };

function makeController() {
  const basket: any = {
    getOverview: jest.fn().mockResolvedValue({ latest: [], stale: [] }),
    recordPrice: jest.fn().mockResolvedValue({ id: 'price-1' }),
    fetchFromApis: jest.fn().mockResolvedValue({ results: [] }),
    sendStaleReminders: jest.fn().mockResolvedValue({ stale: [], delivered: true }),
  };
  return { basket, controller: new BasketController(basket as any) };
}

describe('BasketController', () => {
  it('reads the basket overview', async () => {
    const { controller, basket } = makeController();
    await controller.getOverview(USER);
    expect(basket.getOverview).toHaveBeenCalled();
  });

  it('records a price as the acting operator', async () => {
    const { controller, basket } = makeController();
    const dto: any = { provider: 'linode', specKey: 'vps-2vcpu-4gb', amountBdt: 650, source: 'MANUAL' };
    await controller.record(dto, USER);
    expect(basket.recordPrice).toHaveBeenCalledWith(dto, USER.id, USER);
  });

  it('fetches from provider APIs with the operator-supplied plan', async () => {
    const { controller, basket } = makeController();
    const dto: any = { vultr: { planId: 'vc2-2c-4gb', specKey: 'vps-2vcpu-4gb', fxRateBdtPerUsd: 120 } };
    await controller.fetch(dto, USER);
    expect(basket.fetchFromApis).toHaveBeenCalledWith(dto, USER.id, undefined, USER);
  });

  it('triggers stale-provider reminders as the acting operator', async () => {
    const { controller, basket } = makeController();
    await controller.remind(USER);
    expect(basket.sendStaleReminders).toHaveBeenCalledWith(USER.id, USER);
  });
});
