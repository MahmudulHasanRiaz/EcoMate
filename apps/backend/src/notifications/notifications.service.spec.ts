import { attachSqlFake, installTenantContext } from '../testing/sql-fake';
installTenantContext();
jest.mock('../queue/email-queue/email-queue.service', () => ({
  EmailQueueService: class {},
}));

import { NotificationsService } from './notifications.service';

describe('NotificationsService honest status (gorust-audit-c)', () => {
  const make = () => {
    const prisma = {
      notificationSetting: {
        findFirst: jest.fn().mockResolvedValue({ enabled: true }),
      },
      notificationLog: {
        create: jest.fn().mockImplementation(({ data }) => data),
      },
    };
    const emailQueue = { send: jest.fn().mockResolvedValue(undefined) };
    return {
      prisma,
      emailQueue,
      svc: new NotificationsService(attachSqlFake(prisma as any), emailQueue as any, attachSqlFake(prisma as any) as never),
    };
  };

  it('logs pending (not sent) when email is only enqueued', async () => {
    const { svc, emailQueue } = make();
    const log: any = await svc.sendNotification({
      channel: 'email',
      eventType: 'order_confirmation',
      recipient: 'a@b.com',
      subject: 'Hi',
      content: 'x',
    } as any);
    expect(emailQueue.send).toHaveBeenCalledTimes(1);
    expect(log.status).toBe('pending');
  });

  it('fails loudly for a channel with no dispatch path', async () => {
    const { svc, emailQueue } = make();
    const log: any = await svc.sendNotification({
      channel: 'sms',
      eventType: 'order_confirmation',
      recipient: '01700000000',
      content: 'x',
    } as any);
    expect(emailQueue.send).not.toHaveBeenCalled();
    expect(log.status).toBe('failed');
    expect(log.error).toContain('channel_not_implemented');
  });
});
