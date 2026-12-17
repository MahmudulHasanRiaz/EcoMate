import { AuditService } from './audit.service';

/**
 * Packet33-C: closure 'audit.writes' + purpose 'audit.write' +
 * job 'audit-record' + the actor-override set are registered
 * (packet33 integration, flag OFF). Flag off = Prisma; flag on
 * engages the SQL descriptor path; record() never throws and
 * never logs bound values on either path.
 */
describe('AuditService (Packet33-C dual-path guard)', () => {
  const OP = '11111111-1111-4111-8111-111111111111';

  function make(flagOn = false) {
    const create = jest.fn().mockResolvedValue({});
    const withPlatform = jest.fn().mockResolvedValue(undefined);
    const service = new AuditService(
      { auditLog: { create } } as never,
      { withPlatform } as never,
      { isEnabled: () => flagOn } as never,
    );
    return { service, create, withPlatform };
  }

  it('stays Prisma while audit.writes flag is off', async () => {
    const { service, create, withPlatform } = make();
    await service.record({
      actorId: OP,
      tenantId: OP,
      action: 'tenant.cancel',
      entity: 'Tenant',
      entityId: OP,
      after: { atPeriodEnd: true },
    });
    expect(withPlatform).not.toHaveBeenCalled();
    expect(create).toHaveBeenCalledWith({
      data: {
        actorType: 'PLATFORM',
        actorId: OP,
        tenantId: OP,
        action: 'tenant.cancel',
        entity: 'Tenant',
        entityId: OP,
        before: undefined,
        after: { atPeriodEnd: true },
        ip: null,
        userAgent: null,
      },
    });
  });

  it('flag on: engages SQL descriptor path, no Prisma create', async () => {
    const { service, create, withPlatform } = make(true);
    await service.record({
      actorId: OP,
      tenantId: OP,
      action: 'tenant.cancel',
      entity: 'Tenant',
      entityId: OP,
      after: { atPeriodEnd: true },
    });
    expect(create).not.toHaveBeenCalled();
    expect(withPlatform).toHaveBeenCalledTimes(1);
    const audit = withPlatform.mock.calls[0][2].audit;
    expect(audit).toMatchObject({
      actorId: OP,
      action: 'tenant.cancel',
      entity: 'Tenant',
      entityId: OP,
      tenantId: OP,
    });
  });

  it('Packet36-C: ip/userAgent records dual-path, riding the minted ctx (never the descriptor)', async () => {
    const { service, create, withPlatform } = make(true);
    await service.record({
      actorId: OP,
      action: 'auth.login',
      entity: 'PlatformUser',
      entityId: OP,
      ip: '203.0.113.7',
      userAgent: 'test-agent',
    });
    expect(create).not.toHaveBeenCalled();
    expect(withPlatform).toHaveBeenCalledTimes(1);
    const [ctx, , opts] = withPlatform.mock.calls[0];
    expect(ctx.ip).toBe('203.0.113.7');
    expect(ctx.userAgent).toBe('test-agent');
    expect(ctx.identity).toEqual({ kind: 'system', job: 'audit-record' });
    expect(opts.audit).not.toHaveProperty('ip');
    expect(opts.audit).not.toHaveProperty('userAgent');
    expect(opts.audit).toMatchObject({ actorId: OP, action: 'auth.login' });
  });

  it('Packet36-C: ip/userAgent records stay Prisma while flag is off (parity)', async () => {
    const { service, create, withPlatform } = make(false);
    await service.record({
      actorId: OP,
      action: 'auth.login',
      entity: 'PlatformUser',
      entityId: OP,
      ip: '203.0.113.7',
      userAgent: 'test-agent',
    });
    expect(withPlatform).not.toHaveBeenCalled();
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          ip: '203.0.113.7',
          userAgent: 'test-agent',
        }),
      }),
    );
  });

  it('never throws and never logs bound values on failure', async () => {
    const { service, withPlatform } = make(true);
    const secret = 'SENTINEL-SECRET-VALUE';
    withPlatform.mockRejectedValue(
      Object.assign(new Error(`duplicate key ${secret}`), {
        code: 'P2002',
      }),
    );
    const error = jest
      .spyOn(
        (service as unknown as { logger: { error: (m: string) => void } })
          .logger,
        'error',
      )
      .mockImplementation(() => undefined);
    await expect(
      service.record({
        actorId: OP,
        action: 'settings.update',
        entity: 'PlatformSetting',
        after: { token: secret },
      }),
    ).resolves.toBeUndefined();
    expect(error).toHaveBeenCalledTimes(1);
    expect(String(error.mock.calls[0][0])).not.toContain(secret);
    expect(String(error.mock.calls[0][0])).toContain('P2002');
  });
});
