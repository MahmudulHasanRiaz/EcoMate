import { attachSqlFake, installTenantContext } from '../../testing/sql-fake';
import { DATABASE_SERVICE } from '../../database/database.module';
installTenantContext();
import { Test, TestingModule } from '@nestjs/testing';
import { AttributesService } from '../attributes.service';
import { PrismaService } from '../../prisma/prisma.service';

describe('AttributesService (swatch image)', () => {
  let svc: AttributesService;
  let prisma: {
    attribute: { findFirst: jest.Mock; update: jest.Mock; create: jest.Mock };
    attributeValue: {
      findFirst: jest.Mock;
      findFirst: jest.Mock;
      create: jest.Mock;
      createMany: jest.Mock;
      update: jest.Mock;
    };
  };

  beforeEach(async () => {
    prisma = {
      attribute: { findFirst: jest.fn(), update: jest.fn(), create: jest.fn() },
      attributeValue: {
        findFirst: jest.fn(),
        findUnique: jest.fn(),
        create: jest.fn(),
        createMany: jest.fn().mockResolvedValue({ count: 2 }),
        update: jest.fn(),
      },
    };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AttributesService,
        ...(() => { const __p = attachSqlFake(prisma); return [{ provide: PrismaService, useValue: __p }, { provide: DATABASE_SERVICE, useValue: __p }]; })(),
      ],
    }).compile();
    svc = module.get<AttributesService>(AttributesService);
  });

  it('persists image on addValue', async () => {
    prisma.attribute.findFirst.mockResolvedValue({ id: 'a1' });
    prisma.attributeValue.findFirst.mockResolvedValue(null);
    prisma.attributeValue.create.mockResolvedValue({ id: 'v1' });

    await svc.addValue('a1', { value: 'Black', image: '/sw/black.jpg' });

    expect(prisma.attributeValue.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ value: 'Black', image: '/sw/black.jpg' }),
    });
  });

  it('addValue P2002 race surfaces as the same conflict, never raw Prisma', async () => {
    prisma.attribute.findFirst.mockResolvedValue({ id: 'a1' });
    prisma.attributeValue.findFirst.mockResolvedValue(null);
    prisma.attributeValue.create.mockRejectedValue({ code: 'P2002' });

    await expect(svc.addValue('a1', { value: 'Black' })).rejects.toThrow(
      'Value already exists for this attribute',
    );
  });

  it('create dedupes repeated DTO values (first wins) before createMany', async () => {
    prisma.attribute.findFirst.mockResolvedValue(null);
    prisma.attribute.create.mockResolvedValue({ id: 'a1', values: [] });

    await svc.create({
      name: 'Color',
      values: [
        { value: 'Red', hexCode: '#FF0000' },
        { value: 'Blue' },
        { value: 'Red', hexCode: '#00FF00' },
      ],
    } as any);

    // SQL path: values are a separate AttributeValue bulk insert.
    const data = prisma.attributeValue.createMany.mock.calls[0][0].data;
    expect(data.map((v: any) => v.value)).toEqual(['Red', 'Blue']);
    expect(data[0].hexCode).toBe('#FF0000');
  });

  it('updates hex + image on updateValue, 404 on unknown id', async () => {
    prisma.attributeValue.findFirst.mockResolvedValue({ id: 'v1' });
    prisma.attributeValue.update.mockResolvedValue({ id: 'v1' });

    await svc.updateValue('v1', { image: '/sw/b.jpg' });
    expect(prisma.attributeValue.update).toHaveBeenCalledWith({
      where: { id: 'v1' },
      data: { image: '/sw/b.jpg' },
    });

    prisma.attributeValue.findFirst.mockResolvedValue(null);
    await expect(svc.updateValue('nope', {})).rejects.toThrow(
      'Attribute value not found',
    );
  });

  it('rejects invalid swatchFit on attribute update', async () => {
    prisma.attribute.findFirst.mockResolvedValue({ id: 'a1' });
    await expect(svc.update('a1', { swatchFit: 'stretch' } as any)).rejects.toThrow(
      'swatchFit must be cover or contain',
    );
    expect(prisma.attribute.update).not.toHaveBeenCalled();
  });

  it('persists valid swatchFit', async () => {
    prisma.attribute.findFirst.mockResolvedValue({ id: 'a1' });
    prisma.attribute.update.mockResolvedValue({ id: 'a1' });
    await svc.update('a1', { swatchFit: 'contain' });
    expect(prisma.attribute.update).toHaveBeenCalledWith({
      where: { id: 'a1' },
      data: { swatchFit: 'contain' },
    });
  });
});
