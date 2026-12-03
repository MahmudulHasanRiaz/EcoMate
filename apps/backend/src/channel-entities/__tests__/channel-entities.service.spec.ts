import { ChannelEntitiesService, slugify } from '../channel-entities.service';
describe('ChannelEntitiesService', () => {
  it('slugify showroom name', () => { expect(slugify('Dhaka Flagship!')).toBe('dhaka-flagship'); });
  it('rejects unknown messaging platform', async () => {
    const svc = new ChannelEntitiesService({} as any);
    await expect(svc.createEntity({ channel: 'MESSAGING', platform: 'myspace', name: 'X' })).rejects.toThrow('Unknown messaging platform');
  });
  it('assignStaff dedupes roles', async () => {
    const upsert = jest.fn(async (a: any) => a.create);
    const prisma: any = {
      warehouse: { findFirst: jest.fn(async () => ({ id: 'w1' })) },
      userProfile: { findFirst: jest.fn(async () => ({ id: 'u1' })) },
      posShowroomStaff: { upsert },
    };
    const svc = new ChannelEntitiesService(prisma);
    const r: any = await svc.assignStaff('w1', { userId: 'u1', roles: ['POS_CASHIER','POS_CASHIER','POS_SALESMAN'] });
    expect(r.roles).toEqual(['POS_CASHIER','POS_SALESMAN']);
  });
});
