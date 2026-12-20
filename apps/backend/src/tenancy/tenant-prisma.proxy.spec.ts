import { ForbiddenException } from '@nestjs/common';
import { runWithTenant } from './tenant-context';
import { createTenantPrismaProxy } from './tenant-prisma.proxy';

describe('createTenantPrismaProxy', () => {
  it('keeps target members and forwards model access to the current tenant client', () => {
    const target = {
      own: () => 'own',
      lifecycle: 'target',
    };
    const tenantClient = {
      bar: 'tenant-value',
      foo: jest.fn(() => 'tenant-call'),
    };
    const manager = { getClient: jest.fn(() => tenantClient) };

    const proxy = createTenantPrismaProxy(target, manager as any) as any;

    expect(proxy.own()).toBe('own');
    expect(proxy.lifecycle).toBe('target');

    runWithTenant({ tenantId: 'tenant-a', slug: 'acme' }, () => {
      expect(proxy.foo()).toBe('tenant-call');
      expect(proxy.bar).toBe('tenant-value');
    });

    expect(manager.getClient).toHaveBeenCalledWith('tenant-a');
  });

  it('fails closed outside a tenant context', () => {
    const proxy = createTenantPrismaProxy(
      {},
      { getClient: jest.fn(() => ({ foo: () => 'x' })) } as any,
    ) as any;

    expect(() => proxy.foo()).toThrow(ForbiddenException);
  });

  it('answers framework probes without a tenant context', () => {
    const manager = { getClient: jest.fn(() => ({})) };
    const proxy = createTenantPrismaProxy({}, manager as any) as any;

    // Nest promise-likeness check during provider instantiation.
    expect(proxy.then).toBeUndefined();
    expect(proxy.catch).toBeUndefined();
    expect(proxy[Symbol.toStringTag]).toBeUndefined();
    // Nest lifecycle hooks absent from PrismaService target.
    for (const hook of [
      'onModuleInit',
      'onApplicationBootstrap',
      'onModuleDestroy',
      'beforeApplicationShutdown',
      'onApplicationShutdown',
      'inspect',
      'toJSON',
    ]) {
      expect(proxy[hook]).toBeUndefined();
    }
    expect(manager.getClient).not.toHaveBeenCalled();
  });
});
