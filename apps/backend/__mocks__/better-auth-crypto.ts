import { jest } from '@jest/globals';

// @types/jest 30 no longer declares a global `jest` value, so the mock must
// import it from '@jest/globals' (the Jest 30 / ESM-safe source).
// Bare `jest.fn()` there is typed Mock<UnknownFunction>, whose
// mockResolvedValue takes `never`; type the mock by its resolved value
// instead. Runtime behaviour is unchanged: jest.fn().mockResolvedValue(value).
const mockResolved = <T>(value: T) =>
  jest.fn<(...args: any[]) => Promise<T>>().mockResolvedValue(value);

export const hashPassword = mockResolved('$2a$12$hashedpassword');
