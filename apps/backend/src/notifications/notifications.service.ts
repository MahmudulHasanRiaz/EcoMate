import {
  tenantCompound,
  getTenantContext,
  requireTenantId,
} from '../tenancy/tenant-context';
import { Inject, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import {
  CLOSURE_FLAGS,
  type ClosureFlagsService,
  type ClosureKey,
} from '../database/flags';
import {
  SHADOW_COMPARE,
  shadowReadOrNull,
  type ShadowCompareService,
} from '../database/shadow';
import { NotificationsDrizzleRepository } from './notifications-drizzle.repository';
import {
  NotificationsSendLogDrizzleRepository,
  selectNotificationsSendLog,
  type NotificationLogCreateInput,
} from './notifications-send-log-drizzle.repository';
import { EmailQueueService } from '../queue/email-queue/email-queue.service';
import { CreateNotificationSettingDto } from './dto/create-notification-setting.dto';
import { UpdateNotificationSettingDto } from './dto/update-notification-setting.dto';
import { SendNotificationDto } from './dto/send-notification.dto';

@Injectable()
export class NotificationsService {
  private readonly drizzleReads?: NotificationsDrizzleRepository;
  private readonly drizzleSendLog?: NotificationsSendLogDrizzleRepository;

  /**
   * DatabaseService and ClosureFlagsService are optional (appended
   * after the existing params) so existing tests and any boot
   * without those modules keep working on the Prisma path
   * (fail-to-Prisma). NotificationsModule imports both; construction
   * never connects (lazy pool), so flag-off boot is unchanged.
   */
  constructor(
    private readonly prisma: PrismaService,
    private readonly emailQueueService: EmailQueueService,
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
    @Optional()
    @Inject(SHADOW_COMPARE)
    private shadow?: ShadowCompareService,
  ) {
    this.drizzleReads = database
      ? new NotificationsDrizzleRepository(database)
      : undefined;
    this.drizzleSendLog = database
      ? new NotificationsSendLogDrizzleRepository(database)
      : undefined;
  }

  /**
   * Dual-path read selection (packet5, coupons pattern): the
   * closure-flag system is the only enable path —
   * 'notifications.reads' via DRIZZLE_CLOSURES /
   * DRIZZLE_CLOSURE_NOTIFICATIONS_READS (+ optional tenant cohort),
   * gated by the DRIZZLE_DATABASE_ENABLED master switch. Anything
   * else — flags unwired, default off, master off, cohort mismatch
   * — is the Prisma path. Rollback is flipping the closure flag off.
   *
   * Scope is the pure admin reads ONLY (findAllSettings/
   * findAllLogs). Settings writes have their own closure
   * ('notifications.writes', drizzleWrite below); sendNotification
   * has its own whole-op closure ('notifications.send-log',
   * packet50-B, flag OFF).
   *
   * The cohort check uses the tenant from request context when one
   * is present (cohort configured + no tenant = off, per
   * closure-flag semantics); requireTenantId() runs only once
   * Drizzle is selected, for the query itself, so the Prisma path
   * never gains a tenant-context requirement it did not have.
   * Enabled but no DatabaseService wired is a misconfiguration and
   * throws — silently serving Prisma would mask it, and a Drizzle
   * error likewise surfaces instead of falling back.
   *
   * The 'notifications.reads' registry entry + env companions land
   * in the packet5 integration packet (not touched here); defaults
   * off (fail-to-Prisma) until then.
   */
  private drizzleRead(): {
    repository: NotificationsDrizzleRepository;
    tenantId: string;
  } | null {
    const tenantId = getTenantContext()?.tenantId;
    if (!this.flags?.isClosureEnabled('notifications.reads', tenantId)) {
      return null;
    }
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "notifications.reads" is enabled but DatabaseService ' +
          'is not wired into NotificationsModule; refusing to silently ' +
          'fall back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  /**
   * Dual-path write selection (packet17-G, designations pattern):
   * 'notifications.writes' via DRIZZLE_CLOSURES /
   * DRIZZLE_CLOSURE_NOTIFICATIONS_WRITES (+ cohort), gated by
   * DRIZZLE_DATABASE_ENABLED. Default off = Prisma. Registry entry
   * + env companions land in the packet17 integration packet (cast
   * goes away then); until registered production warns + fails to
   * Prisma. sendNotification never follows this selection
   * (its own 'notifications.send-log' selector instead).
   */
  private drizzleWrite(): {
    repository: NotificationsDrizzleRepository;
    tenantId: string;
  } | null {
    if (!this.flags) return null;
    const tenantId = getTenantContext()?.tenantId;
    if (
      !this.flags.isClosureEnabled(
        'notifications.writes' as ClosureKey,
        tenantId,
      )
    ) {
      return null;
    }
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "notifications.writes" is enabled but DatabaseService ' +
          'is not wired into NotificationsModule; refusing to silently ' +
          'fall back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  async createSetting(dto: CreateNotificationSettingDto) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      return drizzle.repository.upsertSetting(drizzle.tenantId, dto);
    }
    return this.prisma.notificationSetting.upsert({
      where: { tenantId_channel_type: tenantCompound({
         channel: dto.channel, type: dto.type ,
       }) },
      create: dto,
      update: dto,
    });
  }

  async findAllSettings() {
    const drizzle = this.drizzleRead();
    if (drizzle) {
      return drizzle.repository.findAllSettings(drizzle.tenantId);
    }
    // Packet44-G shadow dual-read (notifications.reads), OFF
    // default; sendNotification is never shadowed/dual-executed.
    const prismaRead = () => this.prisma.notificationSetting.findMany();
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    return (
      shadowReadOrNull(
        this.shadow,
        'notifications.reads',
        tenantId,
        prismaRead,
        repo && tenantId ? () => repo.findAllSettings(tenantId) : null,
      ) ?? prismaRead()
    );
  }

  async updateSetting(id: string, dto: UpdateNotificationSettingDto) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      try {
        return await drizzle.repository.updateSetting(
          drizzle.tenantId,
          id,
          dto,
        );
      } catch (err) {
        if ((err as { code?: string } | null)?.code === 'P2025') {
          throw new NotFoundException('Notification setting not found');
        }
        throw err;
      }
    }
    const setting = await this.prisma.notificationSetting.findFirst({
      where: { id },
    });
    if (!setting) throw new NotFoundException('Notification setting not found');
    return this.prisma.notificationSetting.update({ where: { id }, data: dto });
  }

  async removeSetting(id: string) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      try {
        return await drizzle.repository.removeSetting(drizzle.tenantId, id);
      } catch (err) {
        if ((err as { code?: string } | null)?.code === 'P2025') {
          throw new NotFoundException('Notification setting not found');
        }
        throw err;
      }
    }
    const setting = await this.prisma.notificationSetting.findFirst({
      where: { id },
    });
    if (!setting) throw new NotFoundException('Notification setting not found');
    return this.prisma.notificationSetting.delete({ where: { id } });
  }

  async sendNotification(dto: SendNotificationDto, performedBy?: string) {
    // Packet50-B whole-op dual-path ('notifications.send-log',
    // flag OFF = exact Prisma legs below): one selector picks
    // BOTH DB legs (setting lookup + log create) or neither;
    // email dispatch between them is shared and outside any
    // tx on both paths, never dual-executed. Context-less
    // stays Prisma; enabled-but-unwired throws pre-dispatch.
    const drizzle = selectNotificationsSendLog(
      this.drizzleSendLog,
      this.flags,
    );
    const createLog = (data: NotificationLogCreateInput) =>
      drizzle
        ? drizzle.repository.createLog(drizzle.tenantId, data)
        : this.prisma.notificationLog.create({ data });
    // Packet59-G shadow (OFF): setting-enabled read leg
    // only, dual-read compare on the projected { enabled }
    // shape (config never compared); log create + email
    // dispatch never dual-executed.
    const prismaLeg = async () => {
      const row = await this.prisma.notificationSetting.findFirst({
        where: {
          channel: dto.channel,
          type: dto.eventType,
        },
      });
      return row ? { enabled: row.enabled } : null;
    };
    const tenantId = getTenantContext()?.tenantId;
    const repo = this.drizzleSendLog;
    const setting = drizzle
      ? await drizzle.repository.findSettingEnabled(
          drizzle.tenantId,
          dto.channel,
          dto.eventType,
        )
      : ((await shadowReadOrNull(
          this.shadow,
          'notifications.send-log',
          tenantId,
          prismaLeg,
          repo && tenantId
            ? () =>
                repo.findSettingEnabled(tenantId, dto.channel, dto.eventType)
            : null,
        )) ?? (await prismaLeg()));

    if (!setting) {
      return createLog({
        channel: dto.channel,
        eventType: dto.eventType,
        recipient: dto.recipient,
        subject: dto.subject,
        content: dto.content,
        status: 'failed',
        error: 'Notification setting not found',
        metadata: performedBy ? { performedBy } : {},
      });
    }

    if (!setting.enabled) {
      return createLog({
        channel: dto.channel,
        eventType: dto.eventType,
        recipient: dto.recipient,
        subject: dto.subject,
        content: dto.content,
        status: 'failed',
        error: 'Notification setting is disabled',
        metadata: performedBy ? { performedBy } : {},
      });
    }

    // Only email has a dispatch path today (DTO restricts channel to
    // 'email'). Anything else must fail loudly — the previous code
    // logged status 'sent' without dispatching (gorust-audit-c).
    if (dto.channel !== 'email') {
      return createLog({
        channel: dto.channel,
        eventType: dto.eventType,
        recipient: dto.recipient,
        subject: dto.subject,
        content: dto.content,
        status: 'failed',
        error: `channel_not_implemented: ${dto.channel}`,
        metadata: performedBy ? { performedBy } : {},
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
      return createLog({
        channel: dto.channel,
        eventType: dto.eventType,
        recipient: dto.recipient,
        subject: dto.subject,
        content: dto.content,
        status: 'pending',
        metadata: performedBy ? { performedBy } : {},
      });
    } catch (error: any) {
      return createLog({
        channel: dto.channel,
        eventType: dto.eventType,
        recipient: dto.recipient,
        subject: dto.subject,
        content: dto.content,
        status: 'failed',
        error: error.message,
        metadata: performedBy ? { performedBy } : {},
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

    const drizzle = this.drizzleRead();
    if (drizzle) {
      return drizzle.repository.findAllLogs(
        drizzle.tenantId,
        safePage,
        safePerPage,
        channel,
        status,
      );
    }

    const prismaRead = async () => {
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
    };
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    return (
      shadowReadOrNull(
        this.shadow,
        'notifications.reads',
        tenantId,
        prismaRead,
        repo && tenantId
          ? () =>
              repo.findAllLogs(tenantId, safePage, safePerPage, channel, status)
          : null,
      ) ?? prismaRead()
    );
  }
}
