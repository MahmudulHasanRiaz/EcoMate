import { Reflector } from '@nestjs/core';
import { PLATFORM_ROLES_KEY } from '../auth/roles.decorator';
import { ClientReviewsController } from './client-reviews.controller';

function makeController() {
  const service: any = {
    list: jest.fn().mockResolvedValue({ data: [], meta: {} }),
    getById: jest.fn().mockResolvedValue({ id: 'review-1' }),
    create: jest.fn().mockResolvedValue({ id: 'review-1' }),
    update: jest.fn().mockResolvedValue({ id: 'review-1' }),
    delete: jest.fn().mockResolvedValue({ deleted: true }),
  };
  return { service, controller: new ClientReviewsController(service) };
}

describe('ClientReviewsController', () => {
  it('delegates list with the query params', async () => {
    const { service, controller } = makeController();
    await controller.list('2', '10', 'aranya', 'published', { id: 'user-1', role: 'SUPERADMIN' });
    expect(service.list).toHaveBeenCalledWith({
      page: '2',
      limit: '10',
      q: 'aranya',
      status: 'published',
    }, { id: 'user-1', role: 'SUPERADMIN' });
  });

  it('delegates getById', async () => {
    const { service, controller } = makeController();
    await expect(controller.getById('review-1', { id: 'user-1', role: 'SUPERADMIN' })).resolves.toEqual({
      id: 'review-1',
    });
    expect(service.getById).toHaveBeenCalledWith('review-1', { id: 'user-1', role: 'SUPERADMIN' });
  });

  it('delegates create with actor {id, role} (Packet38-E)', async () => {
    const { service, controller } = makeController();
    const dto: any = { reviewerName: 'Ayesha Rahman' };
    await controller.create(dto, { id: 'actor-1', role: 'SUPERADMIN' });
    expect(service.create).toHaveBeenCalledWith(dto, { id: 'actor-1', role: 'SUPERADMIN' });
  });

  it('delegates update with actor {id, role} (Packet38-E)', async () => {
    const { service, controller } = makeController();
    await controller.update('review-1', { status: 'published' } as any, { id: 'actor-1', role: 'SUPERADMIN' });
    expect(service.update).toHaveBeenCalledWith(
      'review-1',
      { status: 'published' },
      { id: 'actor-1', role: 'SUPERADMIN' },
    );
  });

  it('delegates delete with actor {id, role} (Packet38-E)', async () => {
    const { service, controller } = makeController();
    await controller.delete('review-1', { id: 'actor-1', role: 'SUPERADMIN' });
    expect(service.delete).toHaveBeenCalledWith('review-1', { id: 'actor-1', role: 'SUPERADMIN' });
  });

  it('gates reads to READ_ROLES and writes to SUPERADMIN/BILLING', () => {
    const reflector = new Reflector();
    const rolesOf = (method: keyof ClientReviewsController) =>
      reflector.get<string[]>(
        PLATFORM_ROLES_KEY,
        ClientReviewsController.prototype[method],
      );
    expect(rolesOf('list')).toEqual(['SUPERADMIN', 'BILLING', 'SUPPORT']);
    expect(rolesOf('getById')).toEqual(['SUPERADMIN', 'BILLING', 'SUPPORT']);
    expect(rolesOf('create')).toEqual(['SUPERADMIN', 'BILLING']);
    expect(rolesOf('update')).toEqual(['SUPERADMIN', 'BILLING']);
    expect(rolesOf('delete')).toEqual(['SUPERADMIN', 'BILLING']);
  });
});
