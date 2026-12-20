import {
  createPrismaServiceMock,
  createThrowingPrismaFake,
} from './fake-prisma-client';

describe('createThrowingPrismaFake', () => {
  it('throws naming the accessed delegate', () => {
    const fake = createThrowingPrismaFake('packet00 golden');
    expect(() => fake.brand).toThrow(
      /Prisma client removed \(packet00 golden\): "brand"/,
    );
    expect(() => fake.$transaction).toThrow(/"\$transaction"/);
  });

  it('keeps disconnect/connect and framework probes safe', async () => {
    const fake = createThrowingPrismaFake();
    await expect(fake.$disconnect()).resolves.toBeUndefined();
    await expect(fake.$connect()).resolves.toBeUndefined();
    expect(fake.then).toBeUndefined();
    expect(fake.onModuleDestroy).toBeUndefined();
    expect(fake.toJSON).toBeUndefined();
  });
});

describe('createPrismaServiceMock', () => {
  it('passes the mock itself to $transaction callbacks', async () => {
    const mock = createPrismaServiceMock({
      brand: { findMany: jest.fn().mockResolvedValue([{ id: 'b1' }]) },
    });
    const rows = await mock.$transaction((tx: typeof mock) =>
      tx.brand.findMany(),
    );
    expect(rows).toEqual([{ id: 'b1' }]);
  });

  it('resolves $transaction array form', async () => {
    const mock = createPrismaServiceMock();
    await expect(
      mock.$transaction([Promise.resolve(1), Promise.resolve(2)]),
    ).resolves.toEqual([1, 2]);
  });
});
