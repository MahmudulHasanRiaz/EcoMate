import { tenantCompound } from '../tenancy/tenant-context';
import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { EmailQueueService } from '../queue/email-queue/email-queue.service';
import { CreateNotificationSettingDto } from './dto/create-notification-setting.dto';
import { UpdateNotificationSettingDto } from './dto/update-notification-setting.dto';
import { SendNotificationDto } from './dto/send-notification.dto';

@Injectable()
export class NotificationsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly emailQueueService: EmailQueueService,
  ) {}

  async createSetting(dto: CreateNotificationSettingDto) {
    return this.prisma.notificationSetting.upsert({
      where: { tenantId_channel_type: tenantCompound({
         channel: dto.channel, type: dto.type ,
       }) },
      create: dto,
      update: dto,
    });
  }

  async findAllSettings() {
    return this.prisma.notificationSetting.findMany();
  }

  async updateSetting(id: string, dto: UpdateNotificationSettingDto) {
    const setting = await this.prisma.notificationSetting.findFirst({
      where: { id },
    });
    if (!setting) throw new NotFoundException('Notification setting not found');
    return this.prisma.notificationSetting.update({ where: { id }, data: dto });
  }

  async removeSetting(id: string) {
    const setting = await this.prisma.notificationSetting.findFirst({
      where: { id },
    });
    if (!setting) throw new NotFoundException('Notification setting not found');
    return this.prisma.notificationSetting.delete({ where: { id } });
  }

  async sendNotification(dto: SendNotificationDto, performedBy?: string) {
    const setting = await this.prisma.notificationSetting.findFirst({
      where: {
         channel: dto.channel, type: dto.eventType ,
      },
    });

    if (!setting) {
      return this.prisma.notificationLog.create({
        data: {
          channel: dto.channel,
          eventType: dto.eventType,
          recipient: dto.recipient,
          subject: dto.subject,
          content: dto.content,
          status: 'failed',
          error: 'Notification setting not found',
          metadata: performedBy ? { performedBy } : {},
        },
      });
    }

    if (!setting.enabled) {
      return this.prisma.notificationLog.create({
        data: {
          channel: dto.channel,
          eventType: dto.eventType,
          recipient: dto.recipient,
          subject: dto.subject,
          content: dto.content,
          status: 'failed',
          error: 'Notification setting is disabled',
          metadata: performedBy ? { performedBy } : {},
        },
      });
    }

    // Only email has a dispatch path today (DTO restricts channel to
    // 'email'). Anything else must fail loudly — the previous code
    // logged status 'sent' without dispatching (gorust-audit-c).
    if (dto.channel !== 'email') {
      return this.prisma.notificationLog.create({
        data: {
          channel: dto.channel,
          eventType: dto.eventType,
          recipient: dto.recipient,
          subject: dto.subject,
          content: dto.content,
          status: 'failed',
          error: `channel_not_implemented: ${dto.channel}`,
          metadata: performedBy ? { performedBy } : {},
        },
      });
    }

    try {
      await this.emailQueueService.send({
        to: dto.recipient,
        subject: dto.subject || '',
        template: 'notification',
        context: { content: dto.content },
      });

      // Enqueued != sent: delivery happens in the email worker and can
      // still fail (balance, SMTP). Log 'pending' (admin status vocabulary), never 'sent', here.
      return this.prisma.notificationLog.create({
        data: {
          channel: dto.channel,
          eventType: dto.eventType,
          recipient: dto.recipient,
          subject: dto.subject,
          content: dto.content,
          status: 'pending',
          metadata: performedBy ? { performedBy } : {},
        },
      });
    } catch (error: any) {
      return this.prisma.notificationLog.create({
        data: {
          channel: dto.channel,
          eventType: dto.eventType,
          recipient: dto.recipient,
          subject: dto.subject,
          content: dto.content,
          status: 'failed',
          error: error.message,
          metadata: performedBy ? { performedBy } : {},
        },
      });
    }
  }

  async findAllLogs(
    page: number = 1,
    perPage: number = 20,
    channel?: string,
    status?: string,
  ) {
    const where: any = {};
    if (channel) where.channel = channel;
    if (status) where.status = status;

    const safePage = Math.max(1, page);
    const safePerPage = Math.min(100, Math.max(1, perPage));

    const [data, total] = await Promise.all([
      this.prisma.notificationLog.findMany({
        where,
        skip: (safePage - 1) * safePerPage,
        take: safePerPage,
        orderBy: { sentAt: 'desc' },
      }),
      this.prisma.notificationLog.count({ where }),
    ]);

    return {
      data,
      meta: {
        total,
        page: safePage,
        perPage: safePerPage,
        totalPages: Math.ceil(total / safePerPage),
      },
    };
  }
}
