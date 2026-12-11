import { jest } from '@jest/globals';
import { PrismaClient } from '@prisma/client';

// @types/jest 30 no longer declares a global `jest` value, so the mock must
// import it from '@jest/globals' (the Jest 30 / ESM-safe source).
// Bare `jest.fn()` there is typed Mock<UnknownFunction>, whose
// mockResolvedValue takes `never`; type the mock by its resolved value
// instead. Runtime behaviour is unchanged: jest.fn().mockResolvedValue(value).
const mockResolved = <T>(value: T) =>
  jest.fn<(...args: any[]) => Promise<T>>().mockResolvedValue(value);

const mockBetterAuthUser = {
  create: mockResolved({ id: 'mock-ba-id', email: 'test@example.com' }),
  findFirst: mockResolved(null),
  update: mockResolved({}),
  delete: mockResolved({}),
  findMany: mockResolved([]),
};

const mockAccount = {
  create: mockResolved({ id: 'mock-account-id' }),
  findFirst: mockResolved(null),
  findMany: mockResolved([]),
  delete: mockResolved({}),
};

const mockSession = {
  findFirst: mockResolved(null),
  findMany: mockResolved([]),
  delete: mockResolved({}),
  create: mockResolved({}),
};

export const baPrisma = {
  betterAuthUser: mockBetterAuthUser,
  betterAuthAccount: mockAccount,
  account: mockAccount,
  session: mockSession,
  $transaction: jest.fn((cb: any) => cb(baPrisma)),
} as unknown as PrismaClient;
