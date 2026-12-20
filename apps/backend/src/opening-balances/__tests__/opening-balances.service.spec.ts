import { attachSqlFake, installTenantContext } from '../../testing/sql-fake';
import { DATABASE_SERVICE } from '../../database/database.module';
installTenantContext();
import { Test, TestingModule } from '@nestjs/testing';
import { NotFoundException, BadRequestException } from '@nestjs/common';
import { OpeningBalancesService } from '../opening-balances.service';
import { PrismaService } from '../../prisma/prisma.service';

describe('OpeningBalancesService', () => {
  let service: OpeningBalancesService;
  let prisma: PrismaService;

  const mockBalance = {
    id: 'ob-1',
    accountId: 'acc-1',
    periodId: 'fp-1',
    debit: 100000,
    credit: 0,
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        OpeningBalancesService,
        ...(() => { const __p = attachSqlFake({
            openingBalance: {
              findMany: jest.fn().mockResolvedValue([mockBalance]),
              findFirst: jest.fn().mockResolvedValue(mockBalance),
              upsert: jest.fn().mockResolvedValue(mockBalance),
            },
            account: {
              findFirst: jest
                .fn()
                .mockResolvedValue({ id: 'acc-1', name: 'Cash' }),
            },
            financialPeriod: {
              findFirst: jest
                .fn()
                .mockResolvedValue({ id: 'fp-1', isClosed: false }),
            },
          }); return [{ provide: PrismaService, useValue: __p }, { provide: DATABASE_SERVICE, useValue: __p }]; })(),
      ],
    }).compile();

    service = module.get<OpeningBalancesService>(OpeningBalancesService);
    prisma = module.get<PrismaService>(PrismaService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('setBalance', () => {
    it('should set opening balance for account in period', async () => {
      const result = await service.setBalance({
        accountId: 'acc-1',
        periodId: 'fp-1',
        debit: 100000,
        credit: 0,
      });
      expect(result).toMatchObject({
        id: mockBalance.id,
        accountId: mockBalance.accountId,
        periodId: mockBalance.periodId,
      });
      expect(String(result.debit)).toBe(String(mockBalance.debit));
      expect(String(result.credit)).toBe(String(mockBalance.credit));
    });

    it('should throw if account not found', async () => {
      jest.spyOn(prisma.account, 'findFirst').mockResolvedValue(null);
      await expect(
        service.setBalance({
          accountId: 'invalid',
          periodId: 'fp-1',
          debit: 100,
          credit: 0,
        }),
      ).rejects.toThrow(NotFoundException);
    });

    it('should throw if both debit and credit are positive', async () => {
      await expect(
        service.setBalance({
          accountId: 'acc-1',
          periodId: 'fp-1',
          debit: 100,
          credit: 50,
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('should throw if both debit and credit are zero', async () => {
      await expect(
        service.setBalance({
          accountId: 'acc-1',
          periodId: 'fp-1',
          debit: 0,
          credit: 0,
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('should throw if period is closed', async () => {
      jest
        .spyOn(prisma.financialPeriod, 'findFirst')
        .mockResolvedValue({ id: 'fp-1', isClosed: true } as any);
      await expect(
        service.setBalance({
          accountId: 'acc-1',
          periodId: 'fp-1',
          debit: 100000,
          credit: 0,
        }),
      ).rejects.toThrow(BadRequestException);
    });
  });

  describe('getBalances', () => {
    it('should return all opening balances for a period', async () => {
      const result = await service.getBalances('fp-1');
      expect(result).toHaveLength(1);
    });
  });
});
