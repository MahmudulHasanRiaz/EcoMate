/**
 * QuotesController wiring (F2): the controller must be registered in
 * PlanChangeRequestsModule (with QuotesService provided + exported for
 * JobsModule's expire-due job) or every /billing/quotes route 404s —
 * the authorization-coverage spec discovers controllers by file scan,
 * so it cannot catch a missing module registration. This spec can.
 */
import 'reflect-metadata';
import { QuotesController } from './quotes.controller';
import { PlanChangeRequestsModule } from './plan-change-requests.module';
import { QuotesService } from '../billing/quotes.service';
import { PLATFORM_ROLES_KEY, READ_ROLES } from '../auth/roles.decorator';

describe('QuotesController module wiring', () => {
  it('is registered as a controller of PlanChangeRequestsModule', () => {
    const controllers =
      Reflect.getMetadata('controllers', PlanChangeRequestsModule) ?? [];
    expect(controllers).toContain(QuotesController);
  });

  it('QuotesService is provided and exported by the same module', () => {
    const providers =
      Reflect.getMetadata('providers', PlanChangeRequestsModule) ?? [];
    const exports_ =
      Reflect.getMetadata('exports', PlanChangeRequestsModule) ?? [];
    expect(providers).toContain(QuotesService);
    expect(exports_).toContain(QuotesService);
  });
});

describe('QuotesController delegation + roles', () => {
  const quotes: any = {
    listForConsole: jest.fn(async () => ['q']),
    listForTenant: jest.fn(async () => ['qt']),
    get: jest.fn(async () => ({ id: 'q1' })),
    create: jest.fn(async () => ({ id: 'q2' })),
    send: jest.fn(async () => ({ id: 'q1', status: 'SENT' })),
    accept: jest.fn(async () => ({ id: 'q1', status: 'ACCEPTED' })),
    decline: jest.fn(async () => ({ id: 'q1', status: 'DECLINED' })),
  };
  const ctl = new QuotesController(quotes);
  const TENANT = '11111111-1111-4111-8111-111111111111';
  const QUOTE = '22222222-2222-4222-8222-222222222222';

  it('delegates reads and writes with actor id', async () => {
    await expect(ctl.list('SENT')).resolves.toEqual(['q']);
    expect(quotes.listForConsole).toHaveBeenCalledWith('SENT');
    await ctl.listForTenant(TENANT);
    expect(quotes.listForTenant).toHaveBeenCalledWith(TENANT);
    await ctl.get(QUOTE);
    expect(quotes.get).toHaveBeenCalledWith(QUOTE);
    await ctl.create(TENANT, { planId: 'p1' } as any, { id: 'op1' });
    expect(quotes.create).toHaveBeenCalledWith(TENANT, { planId: 'p1' }, 'op1', { id: 'op1' });
    await ctl.send(QUOTE, { id: 'op1' });
    expect(quotes.send).toHaveBeenCalledWith(QUOTE, 'op1', { id: 'op1' });
    await ctl.accept(QUOTE, { id: 'op1' });
    expect(quotes.accept).toHaveBeenCalledWith(QUOTE, 'op1', { id: 'op1' });
    await ctl.decline(QUOTE, { reason: 'too much' } as any, { id: 'op1' });
    expect(quotes.decline).toHaveBeenCalledWith(QUOTE, 'too much', 'op1', { id: 'op1' });
  });

  it('reads are READ_ROLES; writes are SUPERADMIN/BILLING only', () => {
    for (const m of ['list', 'listForTenant', 'get'] as const) {
      expect(
        Reflect.getMetadata(PLATFORM_ROLES_KEY, QuotesController.prototype[m]),
      ).toEqual([...READ_ROLES]);
    }
    for (const m of ['create', 'send', 'accept', 'decline'] as const) {
      expect(
        Reflect.getMetadata(PLATFORM_ROLES_KEY, QuotesController.prototype[m]),
      ).toEqual(['SUPERADMIN', 'BILLING']);
    }
  });
});
