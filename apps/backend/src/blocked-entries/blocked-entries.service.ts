import { tenantCompound } from '../tenancy/tenant-context';
import { runPerTenant } from '../tenancy/tenant-job';
import { TenantRegistryService } from '../tenancy/tenant-registry.service';
import {
  Injectable,
  OnModuleInit,
  OnModuleDestroy,
  Logger,
  NotFoundException,
  BadRequestException,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { normalizePhone } from '../common/utils/phone-utils';
import { schedulersEnabled } from '../common/worker-mode';

@Injectable()
export class BlockedEntriesService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(BlockedEntriesService.name);
  private expireInterval: ReturnType<typeof setInterval>;

  constructor(
    private readonly prisma: PrismaService,
    @Optional()
    private readonly tenantRegistry?: TenantRegistryService,
  ) {}

  onModuleInit() {
    // Worker split (WORKER_MODE): the lazy-expire sweep is scheduler work
    // — the api process owns it. In `worker` mode this process only consumes
    // jobs. (The sweep is idempotent, so this is about single ownership,
    // not correctness.)
    if (!schedulersEnabled()) {
      this.logger.log(
        'Blocked-entry expiry sweep skipped (WORKER_MODE=worker — api owns scheduling)',
      );
      return;
    }
    this.expireInterval = setInterval(() => {
      this.lazyExpire().catch((err) => {
        this.logger.error(
          `lazyExpire failed: ${err instanceof Error ? err.message : err}`,
        );
      });
    }, 60_000);
  }

  onModuleDestroy() {
    clearInterval(this.expireInterval);
  }

  async findAll(type?: string, search?: string) {
    const ipWhere: any = {};
    const phoneWhere: any = {};

    if (type && type !== 'all' && type !== 'ip') {
      ipWhere.id = '__none__';
    }
    if (type && type !== 'all' && type !== 'phone') {
      phoneWhere.id = '__none__';
    }

    const [ipBlocks, phoneBlocks] = await Promise.all([
      this.prisma.blockedIp.findMany({
        where: ipWhere,
        orderBy: { blockedAt: 'desc' },
      }),
      this.prisma.blockedPhone.findMany({
        where: phoneWhere,
        orderBy: { blockedAt: 'desc' },
      }),
    ]);

    let entries = [
      ...ipBlocks.map((b) => ({
        id: b.id,
        entryType: 'ip' as const,
        ip: b.ip,
        value: b.ip,
        blockType: b.blockType,
        reason: b.reason,
        blockedAt: b.blockedAt,
        blockedBy: b.blockedBy,
        isActive: b.isActive,
        whitelisted: b.whitelisted,
        autoBlocked: b.autoBlocked,
        expiresAt: b.expiresAt,
      })),
      ...phoneBlocks.map((b) => ({
        id: b.id,
        entryType: 'phone' as const,
        value: b.phone,
        blockType: 'order' as const,
        reason: b.reason,
        blockedAt: b.blockedAt,
        blockedBy: b.blockedBy,
        isActive: b.isActive,
        whitelisted: b.whitelisted,
        autoBlocked: b.autoBlocked,
        expiresAt: b.expiresAt,
      })),
    ];

    if (search) {
      const q = search.toLowerCase();
      entries = entries.filter((e) => e.value.toLowerCase().includes(q));
    }

    return entries;
  }

  async create(dto: {
    type: 'ip' | 'phone';
    value: string;
    reason?: string;
    blockType?: string;
    blockedBy?: string;
  }) {
    if (dto.type !== 'ip' && dto.type !== 'phone') {
      throw new BadRequestException(
        `Invalid block type: ${dto.type}. Must be 'ip' or 'phone'`,
      );
    }

    const blockType = dto.blockType || 'order';

    if (dto.type === 'ip') {
      const existing = await this.prisma.blockedIp.findFirst({
        where: { ip: dto.value },
      });
      if (existing && existing.isActive) {
        return this.prisma.blockedIp.update({
          where: { tenantId_ip: tenantCompound({  ip: dto.value  }) },
          data: {
            blockType: blockType === 'full' ? 'full' : existing.blockType,
            reason: dto.reason ?? existing.reason,
            blockedBy: dto.blockedBy ?? existing.blockedBy,
            blockedAt: new Date(),
            expiresAt: null,
            isActive: true,
          },
        });
      }
      return this.prisma.blockedIp.upsert({
        where: { tenantId_ip: tenantCompound({  ip: dto.value  }) },
        update: {
          blockType,
          reason: dto.reason,
          blockedBy: dto.blockedBy,
          blockedAt: new Date(),
          isActive: true,
          expiresAt: null,
        },
        create: {
          ip: dto.value,
          blockType,
          reason: dto.reason,
          blockedBy: dto.blockedBy,
        },
      });
    } else {
      const phone = normalizePhone(dto.value) || dto.value;
      const existing = await this.prisma.blockedPhone.findFirst({
        where: { phone },
      });
      if (existing && existing.isActive) {
        return this.prisma.blockedPhone.update({
          where: { tenantId_phone: tenantCompound({  phone  }) },
          data: {
            reason: dto.reason ?? existing.reason,
            blockedBy: dto.blockedBy ?? existing.blockedBy,
            blockedAt: new Date(),
            expiresAt: null,
            // A manual block is manual even if an auto-block created the
            // row first — the synced snapshot lists manual blocks only.
            autoBlocked: false,
          },
        });
      }
      return this.prisma.blockedPhone.upsert({
        where: { tenantId_phone: tenantCompound({  phone  }) },
        update: {
          reason: dto.reason,
          blockedBy: dto.blockedBy,
          blockedAt: new Date(),
          isActive: true,
          expiresAt: null,
          autoBlocked: false,
        },
        create: { phone, reason: dto.reason, blockedBy: dto.blockedBy },
      });
    }
  }

  async createAutoBlock(
    type: 'ip' | 'phone',
    value: string,
    blockType: string,
    durationMinutes: number,
  ) {
    const expiresAt = new Date(Date.now() + durationMinutes * 60_000);

    if (type === 'ip') {
      const existing = await this.prisma.blockedIp.findFirst({
        where: { ip: value },
      });
      if (existing?.whitelisted) return null;
      if (existing && existing.isActive) {
        return this.prisma.blockedIp.update({
          where: { tenantId_ip: tenantCompound({  ip: value  }) },
          data: {
            blockType: blockType === 'full' ? 'full' : existing.blockType,
            autoBlocked: true,
            expiresAt,
            blockedAt: new Date(),
            isActive: true,
          },
        });
      }
      return this.prisma.blockedIp.upsert({
        where: { tenantId_ip: tenantCompound({  ip: value  }) },
        update: {
          blockType,
          autoBlocked: true,
          expiresAt,
          blockedAt: new Date(),
          isActive: true,
        },
        create: { ip: value, blockType, autoBlocked: true, expiresAt },
      });
    } else {
      const phone = normalizePhone(value) || value;
      const existing = await this.prisma.blockedPhone.findFirst({
        where: { phone },
      });
      if (existing?.whitelisted) return null;
      if (existing && existing.isActive) {
        return this.prisma.blockedPhone.update({
          where: { tenantId_phone: tenantCompound({  phone  }) },
          data: {
            autoBlocked: true,
            expiresAt,
            blockedAt: new Date(),
            isActive: true,
          },
        });
      }
      return this.prisma.blockedPhone.upsert({
        where: { tenantId_phone: tenantCompound({  phone  }) },
        update: {
          autoBlocked: true,
          expiresAt,
          blockedAt: new Date(),
          isActive: true,
        },
        create: { phone, autoBlocked: true, expiresAt },
      });
    }
  }

  async unblock(type: string, id: string) {
    if (type === 'ip') {
      const entry = await this.prisma.blockedIp.findFirst({ where: { id } });
      if (!entry) throw new NotFoundException(`Blocked IP ${id} not found`);
      await this.prisma.blockedIp.update({
        where: { id },
        data: { isActive: false },
      });
    } else if (type === 'phone') {
      const entry = await this.prisma.blockedPhone.findFirst({
        where: { id },
      });
      if (!entry) throw new NotFoundException(`Blocked phone ${id} not found`);
      await this.prisma.blockedPhone.update({
        where: { id },
        data: { isActive: false },
      });
    } else {
      throw new BadRequestException(
        `Invalid type: ${type}. Must be 'ip' or 'phone'`,
      );
    }
  }

  async toggleWhitelist(type: string, id: string) {
    if (type === 'ip') {
      const entry = await this.prisma.blockedIp.findFirst({ where: { id } });
      if (!entry) throw new NotFoundException(`Blocked IP ${id} not found`);
      await this.prisma.blockedIp.update({
        where: { id },
        data: { whitelisted: !entry.whitelisted },
      });
    } else if (type === 'phone') {
      const entry = await this.prisma.blockedPhone.findFirst({
        where: { id },
      });
      if (!entry) throw new NotFoundException(`Blocked phone ${id} not found`);
      await this.prisma.blockedPhone.update({
        where: { id },
        data: { whitelisted: !entry.whitelisted },
      });
    } else {
      throw new BadRequestException(
        `Invalid type: ${type}. Must be 'ip' or 'phone'`,
      );
    }
  }

  async findFullBlockedIp(ip: string) {
    return this.prisma.blockedIp.findFirst({
      where: {
        ip,
        isActive: true,
        whitelisted: false,
        blockType: 'full',
        OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
      },
    });
  }

  async findOrderBlockedIp(ip: string) {
    return this.prisma.blockedIp.findFirst({
      where: {
        ip,
        isActive: true,
        whitelisted: false,
        blockType: 'order',
        OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
      },
    });
  }

  async findBlockedPhone(phone: string) {
    const normalized = normalizePhone(phone);
    if (!normalized) return null;
    return this.prisma.blockedPhone.findFirst({
      where: {
        phone: normalized,
        isActive: true,
        whitelisted: false,
        OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
      },
    });
  }

  /**
   * Canonical phones with an active MANUAL block, for the synced
   * phone-blocklist snapshot in the store-bridge config
   * (store-bridge-tracking.service.ts: hashed there, never plaintext
   * on the wire). Mirrors findBlockedPhone's live predicate —
   * isActive, not whitelisted, not expired — plus autoBlocked=false:
   * auto-blocks are temporary restriction artefacts judged live, the
   * snapshot is the manual list only (account-suspended customers and
   * IP blocks are likewise out of scope by design).
   *
   * Tenant scope: like every other query in this service, no explicit
   * tenantId filter — PrismaService's tenant context (RLS/extension)
   * scopes the read to the caller's tenant; the bridge controller
   * enters that context before config() runs. Adding a hand-rolled
   * tenant filter here would diverge from findBlockedPhone/findAll.
   *
   * Returns at most `limit` distinct canonical numbers
   * (normalizePhone form). Stored legacy formats collapse via
   * canonicalisation + dedupe, so rows are paged (stable phone order,
   * unique per tenant) until `limit` distinct numbers are collected
   * or the table is exhausted — otherwise duplicates inside the first
   * page could hide further blocked numbers and the caller's
   * truncation flag (it asks for MAX+1) would lie. Numbers that do
   * not normalize to a BD mobile are skipped: the snapshot guard is
   * BD-phone shaped and could never match them.
   */
  async listBlockedPhones(limit: number): Promise<string[]> {
    const cap = Math.floor(limit);
    if (!Number.isFinite(cap) || cap <= 0) return [];
    const now = new Date();
    const phones = new Set<string>();
    let skip = 0;
    while (phones.size < cap) {
      const take = cap - phones.size;
      const rows = await this.prisma.blockedPhone.findMany({
        where: {
          isActive: true,
          whitelisted: false,
          autoBlocked: false,
          OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
        },
        select: { phone: true },
        orderBy: { phone: 'asc' },
        skip,
        take,
      });
      if (rows.length === 0) break;
      skip += rows.length;
      for (const row of rows) {
        const canonical = normalizePhone(row.phone);
        if (canonical) phones.add(canonical);
        if (phones.size >= cap) break;
      }
      // Short page = table exhausted; a full page that added nothing
      // new (all duplicates/invalid) still advances `skip`, so the
      // loop always makes progress and terminates.
      if (rows.length < take) break;
    }
    return [...phones];
  }

  async countPhoneOrders(phone: string, windowMinutes: number) {
    const normalized = normalizePhone(phone);
    if (!normalized) return 0;
    const since = new Date(Date.now() - windowMinutes * 60_000);
    return this.prisma.order.count({
      where: {
        createdAt: { gte: since },
        kind: 'SALE',
        OR: [{ customer: { phone: normalized } }, { guestPhone: normalized }],
      },
    });
  }

  async lazyExpire() {
    await runPerTenant(this.tenantRegistry, async () => {
      if (await this.prisma.isRestoreWriteBlocked()) return;

      const now = new Date();
      await this.prisma.blockedIp.updateMany({
        where: { isActive: true, expiresAt: { lte: now } },
        data: { isActive: false },
      });

      if (await this.prisma.isRestoreWriteBlocked()) return;

      await this.prisma.blockedPhone.updateMany({
        where: { isActive: true, expiresAt: { lte: now } },
        data: { isActive: false },
      });
    });
  }
}
