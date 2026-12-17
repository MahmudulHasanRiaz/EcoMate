import { RateCardController } from './rate-card.controller';
import type { CreateRateCardDto } from './dto/rate-card.dto';

const USER = { id: '22222222-2222-4222-8222-222222222222', role: 'SUPERADMIN' };
const CARD_ID = '33333333-3333-4333-8333-333333333333';

function makeController() {
  const cards: any = {
    getLatest: jest.fn().mockResolvedValue({ version: 2 }),
    getEffective: jest.fn().mockResolvedValue({ version: 2 }),
    listHistory: jest.fn().mockResolvedValue([]),
    createVersion: jest.fn().mockResolvedValue({ id: CARD_ID, version: 3 }),
    publish: jest.fn().mockResolvedValue({ id: CARD_ID, status: 'ACTIVE' }),
    activateDue: jest.fn().mockResolvedValue([]),
  };
  return { cards, controller: new RateCardController(cards as any) };
}

describe('RateCardController', () => {
  it('lists history and reads latest/effective cards', async () => {
    const { controller, cards } = makeController();
    await controller.listHistory();
    expect(cards.listHistory).toHaveBeenCalled();
    await controller.getLatest();
    expect(cards.getLatest).toHaveBeenCalled();
    await controller.getEffective();
    expect(cards.getEffective).toHaveBeenCalled();
  });

  it('creates a version as the acting operator (the maker)', async () => {
    const { controller, cards } = makeController();
    const dto: CreateRateCardDto = {
      effectiveFrom: '2027-01-01T00:00:00+06:00',
      entries: [{ meterKey: 'orders_per_month', unitCost: 0.5 }],
    };
    await controller.create(dto, USER);
    expect(cards.createVersion).toHaveBeenCalledWith(dto, USER.id, USER);
  });

  it('publishes as the acting operator — the service refuses the maker (two-person rule)', async () => {
    const { controller, cards } = makeController();
    await controller.publish(CARD_ID, USER);
    expect(cards.publish).toHaveBeenCalledWith(CARD_ID, USER.id, USER);
  });

  it('activates due scheduled cards as the acting operator', async () => {
    const { controller, cards } = makeController();
    await controller.activateDue(USER);
    expect(cards.activateDue).toHaveBeenCalledWith(USER.id, USER);
  });
});
