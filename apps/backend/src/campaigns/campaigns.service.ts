import {
  Inject,
  Injectable,
  NotFoundException,
  BadRequestException,
  Optional,
} from '@nestjs/common';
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
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';
import { CampaignsDrizzleRepository } from './campaigns-drizzle.repository';
import { CampaignsSendDrizzleRepository } from './campaigns-send-drizzle.repository';
import { EmailQueueService } from '../queue/email-queue/email-queue.service';
import { CreateTemplateDto } from './dto/create-template.dto';
import { UpdateTemplateDto } from './dto/update-template.dto';
import { CreateCampaignDto } from './dto/create-campaign.dto';
import { UpdateCampaignDto } from './dto/update-campaign.dto';

@Injectable()
export class CampaignsService {
  private readonly drizzleReads?: CampaignsDrizzleRepository;
  private readonly drizzleSend?: CampaignsSendDrizzleRepository;

  /**
   * DatabaseService and ClosureFlagsService are optional so existing
   * tests and any boot without those modules keep working on the
   * Prisma path (fail-to-Prisma). CampaignsModule imports both;
   * construction never connects (lazy pool), so flag-off boot is
   * unchanged.
   */
  constructor(
    private prisma: PrismaService,
    private emailQueue: EmailQueueService,
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
    @Optional()
    @Inject(SHADOW_COMPARE)
    private shadow?: ShadowCompareService,
  ) {
    this.drizzleReads = database
      ? new CampaignsDrizzleRepository(database)
      : undefined;
    this.drizzleSend = database
      ? new CampaignsSendDrizzleRepository(database)
      : undefined;
  }

  /**
   * Dual-path read selection (packet5, coupons pattern): the
   * closure-flag system is the only enable path — 'campaigns.reads'
   * via DRIZZLE_CLOSURES / DRIZZLE_CLOSURE_CAMPAIGNS_READS
   * (+ optional tenant cohort), gated by the DRIZZLE_DATABASE_ENABLED
   * master switch. Anything else — flags unwired, default off, master
   * off, cohort mismatch — is the Prisma path. Rollback is flipping
   * the closure flag off.
   *
   * Scope is the pure admin reads ONLY (findAllTemplates/
   * findTemplate/findAll/findOne). Template/campaign CRUD writes
   * have their own closure ('campaigns.writes', drizzleWrite
   * below). sendCampaign/sendTest stay pinned Prisma — including
   * their internal existence/content reads
   * (prismaFindTemplate/prismaFindOne below), so a send never reads
   * through a closure and writes through Prisma.
   *
   * The cohort check uses the tenant from request context when one
   * is present (cohort configured + no tenant = off, per closure-flag
   * semantics); requireTenantId() runs only once Drizzle is selected,
   * for the query itself, so the Prisma path never gains a tenant-
   * context requirement it did not have. Enabled but no
   * DatabaseService wired is a misconfiguration and throws — silently
   * serving Prisma would mask it, and a Drizzle error likewise
   * surfaces instead of falling back.
   *
   * 'campaigns.reads' is registered in closure-flags.registry.ts with
   * env companions (packet5 integration); defaults off.
   */
  private drizzleRead(): {
    repository: CampaignsDrizzleRepository;
    tenantId: string;
  } | null {
    const tenantId = getTenantContext()?.tenantId;
    if (!this.flags?.isClosureEnabled('campaigns.reads', tenantId)) {
      return null;
    }
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "campaigns.reads" is enabled but DatabaseService ' +
          'is not wired into CampaignsModule; refusing to silently ' +
          'fall back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  /**
   * Dual-path write selection (packet17-G, designations pattern):
   * 'campaigns.writes' via DRIZZLE_CLOSURES /
   * DRIZZLE_CLOSURE_CAMPAIGNS_WRITES (+ cohort), gated by
   * DRIZZLE_DATABASE_ENABLED. Default off = Prisma. Registry entry
   * + env companions land in the packet17 integration packet.
   * sendCampaign/sendTest never follow this selection.
   */
  private drizzleWrite(): {
    repository: CampaignsDrizzleRepository;
    tenantId: string;
  } | null {
    if (!this.flags) return null;
    const tenantId = getTenantContext()?.tenantId;
    if (
      !this.flags.isClosureEnabled('campaigns.writes' as ClosureKey, tenantId)
    ) {
      return null;
    }
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "campaigns.writes" is enabled but DatabaseService ' +
          'is not wired into CampaignsModule; refusing to silently ' +
          'fall back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  /** Packet29-E 'campaigns.send-claim' selector (flag OFF default). */
  private drizzleSendClaim(): {
    repository: CampaignsSendDrizzleRepository;
    tenantId: string;
  } | null {
    const tenantId = getTenantContext()?.tenantId;
    if (
      !this.flags?.isClosureEnabled(
        'campaigns.send-claim' as ClosureKey,
        tenantId,
      )
    ) {
      return null;
    }
    if (!this.drizzleSend) {
      throw new Error(
        'Closure "campaigns.send-claim" is enabled but DatabaseService ' +
          'is not wired into CampaignsModule; refusing to silently ' +
          'fall back to Prisma',
      );
    }
    return { repository: this.drizzleSend, tenantId: requireTenantId() };
  }

  private async writeOr404<T>(fn: () => Promise<T>, what: string): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if ((err as { code?: string } | null)?.code === 'P2025') {
        throw new NotFoundException(`${what} not found`);
      }
      throw err;
    }
  }

  /**
   * Prisma existence/content read for the write/send paths ONLY.
   * Deliberately not the dual-path findTemplate: update/remove/
   * create/send must stay wholly on Prisma even when
   * 'campaigns.reads' is enabled (pinned by test).
   */
  private async prismaFindTemplate(id: string) {
    const template = await this.prisma.emailTemplate.findFirst({
      where: { id },
    });
    if (!template) throw new NotFoundException('Template not found');
    return template;
  }

  /** Prisma existence/content read for write/send paths ONLY. */
  private async prismaFindOne(id: string) {
    const campaign = await this.prisma.emailCampaign.findFirst({
      where: { id },
      include: { template: true },
    });
    if (!campaign) throw new NotFoundException('Campaign not found');
    return campaign;
  }

  async createTemplate(dto: CreateTemplateDto) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      return drizzle.repository.createTemplate(drizzle.tenantId, dto);
    }
    return this.prisma.emailTemplate.create({
      data: {
        name: dto.name,
        subject: dto.subject,
        body: dto.body,
        variables: dto.variables ?? undefined,
        isActive: dto.isActive ?? true,
      },
    });
  }

  async findAllTemplates() {
    const drizzle = this.drizzleRead();
    if (drizzle) {
      return drizzle.repository.findAllTemplates(drizzle.tenantId);
    }
    // Packet45-G shadow dual-read (campaigns.reads), OFF default;
    // campaign send/writes are never shadowed/dual-executed.
    const prismaRead = () =>
      this.prisma.emailTemplate.findMany({
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      });
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    return (
      shadowReadOrNull(
        this.shadow,
        'campaigns.reads',
        tenantId,
        prismaRead,
        repo && tenantId ? () => repo.findAllTemplates(tenantId) : null,
      ) ?? prismaRead()
    );
  }

  async findTemplate(id: string) {
    const drizzle = this.drizzleRead();
    const prismaRead = () =>
      this.prisma.emailTemplate.findFirst({ where: { id } });
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    const template = drizzle
      ? await drizzle.repository.findTemplate(drizzle.tenantId, id)
      : await (shadowReadOrNull(
          this.shadow,
          'campaigns.reads',
          tenantId,
          prismaRead,
          repo && tenantId ? () => repo.findTemplate(tenantId, id) : null,
        ) ?? prismaRead());
    if (!template) throw new NotFoundException('Template not found');
    return template;
  }

  async updateTemplate(id: string, dto: UpdateTemplateDto) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      return this.writeOr404(
        () => drizzle.repository.updateTemplate(drizzle.tenantId, id, dto),
        'Template',
      );
    }
    await this.prismaFindTemplate(id);
    const { variables, ...rest } = dto;
    return this.prisma.emailTemplate.update({
      where: { id },
      data: {
        ...rest,
        variables: variables ?? undefined,
      },
    });
  }

  async removeTemplate(id: string) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      return this.writeOr404(
        () => drizzle.repository.removeTemplate(drizzle.tenantId, id),
        'Template',
      );
    }
    await this.prismaFindTemplate(id);
    await this.prisma.emailTemplate.delete({ where: { id } });
  }

  async create(dto: CreateCampaignDto) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      return drizzle.repository.createCampaign(drizzle.tenantId, dto);
    }
    if (dto.templateId) {
      await this.prismaFindTemplate(dto.templateId);
    }
    return this.prisma.emailCampaign.create({
      data: {
        name: dto.name,
        subject: dto.subject,
        templateId: dto.templateId,
        content: dto.content,
        recipients: dto.recipients ?? undefined,
        segmentFilter: dto.segmentFilter ?? undefined,
        scheduledAt: dto.scheduledAt,
      },
    });
  }

  async findAll(page = 1, perPage = 20, status?: string) {
    perPage = Math.min(100, Math.max(1, Math.floor(perPage) || 20));
    const drizzle = this.drizzleRead();
    if (drizzle) {
      return drizzle.repository.findAll(
        drizzle.tenantId,
        page,
        perPage,
        status,
      );
    }
    const where: any = {};
    if (status) where.status = status;

    const prismaRead = async () => {
      const [data, total] = await Promise.all([
        this.prisma.emailCampaign.findMany({
          where,
          skip: (page - 1) * perPage,
          take: perPage,
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          include: { template: { select: { id: true, name: true } } },
        }),
        this.prisma.emailCampaign.count({ where }),
      ]);
      return {
        data,
        meta: { total, page, perPage, totalPages: Math.ceil(total / perPage) },
      };
    };
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    return (
      shadowReadOrNull(
        this.shadow,
        'campaigns.reads',
        tenantId,
        prismaRead,
        repo && tenantId
          ? () => repo.findAll(tenantId, page, perPage, status)
          : null,
      ) ?? prismaRead()
    );
  }

  async findOne(id: string) {
    const drizzle = this.drizzleRead();
    const prismaRead = () =>
      this.prisma.emailCampaign.findFirst({
        where: { id },
        include: { template: true },
      });
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    const campaign = drizzle
      ? await drizzle.repository.findOne(drizzle.tenantId, id)
      : await (shadowReadOrNull(
          this.shadow,
          'campaigns.reads',
          tenantId,
          prismaRead,
          repo && tenantId ? () => repo.findOne(tenantId, id) : null,
        ) ?? prismaRead());
    if (!campaign) throw new NotFoundException('Campaign not found');
    return campaign;
  }

  async update(id: string, dto: UpdateCampaignDto) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      return this.writeOr404(
        () => drizzle.repository.updateCampaign(drizzle.tenantId, id, dto),
        'Campaign',
      );
    }
    await this.prismaFindOne(id);
    if (dto.templateId) {
      await this.prismaFindTemplate(dto.templateId);
    }
    return this.prisma.emailCampaign.update({
      where: { id },
      data: {
        ...dto,
        recipients: dto.recipients ? { set: dto.recipients } : undefined,
        segmentFilter: dto.segmentFilter
          ? { set: dto.segmentFilter }
          : undefined,
      },
    });
  }

  async remove(id: string) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      return this.writeOr404(
        () => drizzle.repository.removeCampaign(drizzle.tenantId, id),
        'Campaign',
      );
    }
    const campaign = await this.prismaFindOne(id);
    if (campaign.status !== 'draft') {
      throw new BadRequestException('Only draft campaigns can be deleted');
    }
    await this.prisma.emailCampaign.delete({ where: { id } });
  }

  async sendCampaign(id: string) {
    const send = this.drizzleSendClaim();
    let recipients: { email: string; name?: string }[];
    let subject: string;
    let htmlBody: string;
    if (send) {
      // Claim tx: row lock + identical validation + conditional
      // draft/scheduled -> sending flip (exactly one sender).
      ({ recipients, subject, htmlBody } = await send.repository.claimForSend(
        send.tenantId,
        id,
        (campaign, template) => {
          if (campaign.status !== 'draft' && campaign.status !== 'scheduled') {
            throw new BadRequestException(
              'Campaign must be draft or scheduled to send',
            );
          }
          const rcpts = campaign.recipients as
            | { email: string; name?: string }[]
            | null;
          if (!rcpts || rcpts.length === 0) {
            throw new BadRequestException('No recipients defined');
          }
          let subj = campaign.subject;
          let body = campaign.content || '';
          if (campaign.templateId && template) {
            subj = campaign.subject || template.subject;
            body = template.body;
          }
          if (!body) {
            throw new BadRequestException('No email content available');
          }
          return { recipients: rcpts, subject: subj, htmlBody: body };
        },
      ));
    } else {
      const campaign = await this.prismaFindOne(id);
      if (campaign.status !== 'draft' && campaign.status !== 'scheduled') {
        throw new BadRequestException(
          'Campaign must be draft or scheduled to send',
        );
      }
      const rcpts = campaign.recipients as
        | { email: string; name?: string }[]
        | null;
      if (!rcpts || rcpts.length === 0) {
        throw new BadRequestException('No recipients defined');
      }
      recipients = rcpts;
      subject = campaign.subject;
      htmlBody = campaign.content || '';
      if (campaign.templateId) {
        const template = await this.prismaFindTemplate(campaign.templateId);
        subject = campaign.subject || template.subject;
        htmlBody = template.body;
      }
      if (!htmlBody) {
        throw new BadRequestException('No email content available');
      }
      await this.prisma.emailCampaign.update({
        where: { id },
        data: { status: 'sending' },
      });
    }

    let sent = 0;
    let failed = 0;

    try {
      const BATCH_SIZE = 10;
      for (let i = 0; i < recipients.length; i += BATCH_SIZE) {
        const batch = recipients.slice(i, i + BATCH_SIZE);
        const results = await Promise.allSettled(
          batch.map(async (recipient) => {
            let personalHtml = htmlBody;
            if (recipient.name) {
              personalHtml = htmlBody.replace(/\{\{name\}\}/g, recipient.name);
            }
            personalHtml = personalHtml.replace(
              /\{\{email\}\}/g,
              recipient.email,
            );

            await this.emailQueue.send({
              to: recipient.email,
              subject,
              context: { html: personalHtml },
            });
          }),
        );
        for (const result of results) {
          if (result.status === 'fulfilled') sent++;
          else failed++;
        }
      }
    } catch {
      try {
        if (send) {
          await send.repository.finalizeSend(send.tenantId, id, {
            status: 'draft',
            totalSent: sent,
            totalFailed: failed,
          });
        } else {
          await this.prisma.emailCampaign.update({
            where: { id },
            data: { status: 'draft', totalSent: sent, totalFailed: failed },
          });
        }
      } catch {
        // suppress secondary error
      }
      throw new Error('Campaign send failed');
    }

    if (send) {
      const done = await send.repository.finalizeSend(send.tenantId, id, {
        status: 'sent',
        totalSent: sent,
        totalFailed: failed,
      });
      if (!done) throw new Error('Campaign send failed');
      return done;
    }
    return this.prisma.emailCampaign.update({
      where: { id },
      data: {
        status: 'sent',
        sentAt: new Date(),
        totalSent: sent,
        totalFailed: failed,
      },
    });
  }

  async sendTest(id: string, email: string) {
    const send = this.drizzleSendClaim();
    let subject: string;
    let htmlBody: string;
    if (send) {
      const { campaign, template } = await send.repository.sendTestContent(
        send.tenantId,
        id,
      );
      subject = campaign.subject;
      htmlBody = campaign.content || '';
      if (campaign.templateId && template) {
        subject = campaign.subject || template.subject;
        htmlBody = template.body;
      }
    } else {
      const campaign = await this.prismaFindOne(id);
      subject = campaign.subject;
      htmlBody = campaign.content || '';
      if (campaign.templateId) {
        const template = await this.prismaFindTemplate(campaign.templateId);
        subject = campaign.subject || template.subject;
        htmlBody = template.body;
      }
    }

    if (!htmlBody) {
      throw new BadRequestException('No email content available');
    }

    htmlBody = htmlBody.replace(/\{\{name\}\}/g, 'Test User');
    htmlBody = htmlBody.replace(/\{\{email\}\}/g, email);

    await this.emailQueue.send({
      to: email,
      subject: `[TEST] ${subject}`,
      context: { html: htmlBody },
    });

    return { message: `Test email sent to ${email}` };
  }
}
