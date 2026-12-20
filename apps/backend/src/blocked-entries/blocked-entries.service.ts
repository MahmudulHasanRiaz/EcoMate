import {
  getTenantContext,
  requireTenantId,
  tenantCompound,
} from '../tenancy/tenant-context';
import { runPerTenant } from '../tenancy/tenant-job';
import { TenantRegistryService } from '../tenancy/tenant-registry.service';
import {
  Inject,
  Injectable,
  OnModuleInit,
  OnModuleDestroy,
  Logger,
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
import { BlockedEntriesDrizzleRepository } from './blocked-entries-drizzle.repository';
import {
  SHADOW_COMPARE,
  shadowReadOrNull,
  type ShadowCompareService,
} from '../database/shadow';
import { normalizePhone } from '../common/utils/phone-utils';
import { schedulersEnabled } from '../common/worker-mode';

/**
 * Audit round2-B: admin list cap per entry type. Auto-blocks can grow
 * this table without bound; the list previously returned every row
 * and filtered `search` in memory. Search is now pushed into both
 * query legs and each leg is capped (newest first, truncation
 * logged) — narrow with search/type to see older entries.
 */
export const BLOCKED_ENTRIES_LIST_CAP = 1000;

@Injectable()
export class BlockedEntriesService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(BlockedEntriesService.name);
  private expireInterval: ReturnType<typeof setInterval>;
  private readonly drizzleCrud?: BlockedEntriesDrizzleRepository;

  /**
   * DatabaseService and ClosureFlagsService are optional (appended
   * after the existing params) so existing tests and any boot
   * without those modules keep working on the Prisma path
   * (fail-to-Prisma). BlockedEntriesModule imports both; construction
   * never connects (lazy pool), so flag-off boot is unchanged.
   */
  constructor(
    private readonly prisma: PrismaService,
    @Optional()
    private readonly tenantRegistry?: TenantRegistryService,
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
    // Packet63-G shadow (OFF): list-leg dual-read compare
    // only; BlockedEntriesModule imports ShadowModule.
    @Optional()
    @Inject(SHADOW_COMPARE)
    private shadow?: ShadowCompareService,
  ) {
    this.drizzleCrud = database
      ? new BlockedEntriesDrizzleRepository(database)
      : undefined;
  }

  /**
   * Dual-path selection (packet9 batch D, settings.writes pattern):
   * the closure-flag system is the only enable path —
   * 'blocked-entries.crud' via DRIZZLE_CLOSURES /
   * DRIZZLE_CLOSURE_BLOCKED_ENTRIES_CRUD (+ optional tenant cohort),
   * gated by the DRIZZLE_DATABASE_ENABLED master switch. Anything
   * else — flags unwired, default off, master off, cohort mismatch —
   * is the Prisma path. Rollback is flipping the closure flag off.
   * Evaluated once per operation, never per query.
   *
   * The cohort check uses the tenant from request/job context when
   * one is present (cohort configured + no tenant = off, per
   * closure-flag semantics); requireTenantId() runs only once
   * Drizzle is selected, so the Prisma path never gains a
   * tenant-context requirement it did not have. Enabled but no
   * DatabaseService wired is a misconfiguration and throws —
   * silently serving Prisma would mask it, and a Drizzle error
   * likewise surfaces instead of falling back.
   *
   * The 'blocked-entries.crud' registry entry + env companions land
   * in the packet9 integration packet (not touched here; the cast
   * below goes away then); defaults off (fail-to-Prisma) until then.
   * The flags-unwired short-circuit runs before getTenantContext()
   * so hand-constructed instances (unit tests) never touch tenant
   * context on the Prisma path.
   */
  private drizzle(): {
    repository: BlockedEntriesDrizzleRepository;
    tenantId: string;
  } | null {
    if (!this.flags) return null;
    const tenantId = getTenantContext()?.tenantId;
    if (
      !this.flags.isClosureEnabled(
        'blocked-entries.crud' as ClosureKey,
        tenantId,
      )
    ) {
      return null;
    }
    if (!this.drizzleCrud) {
      throw new Error(
        'Closure "blocked-entries.crud" is enabled but ' +
          'DatabaseService is not wired into BlockedEntriesModule; ' +
          'refusing to silently fall back to Prisma',
      );
    }
    return { repository: this.drizzleCrud, tenantId: requireTenantId() };
  }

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
    const needle = search?.trim();
    if (needle) {
      ipWhere.ip = { contains: needle, mode: 'insensitive' };
      phoneWhere.phone = { contains: needle, mode: 'insensitive' };
    }

    const drizzle = this.drizzle();
    // Packet63-G shadow (OFF): findAll list dual-read compare
    // only (blockedAt desc + id desc tiebreak both legs);
    // create/unblock/expire writes are never dual-executed.
    const byBlockedDesc = <T extends { id: string; blockedAt: Date }>(
      rows: T[],
    ): T[] =>
      [...rows].sort(
        (a, b) =>
          b.blockedAt.getTime() - a.blockedAt.getTime() ||
          b.id.localeCompare(a.id),
      );
    const prismaLeg = async () => {
      const [ip, phone] = await Promise.all([
        this.prisma.blockedIp.findMany({
          where: ipWhere,
          orderBy: [{ blockedAt: 'desc' }, { id: 'desc' }],
          take: BLOCKED_ENTRIES_LIST_CAP + 1,
        }),
        this.prisma.blockedPhone.findMany({
          where: phoneWhere,
          orderBy: [{ blockedAt: 'desc' }, { id: 'desc' }],
          take: BLOCKED_ENTRIES_LIST_CAP + 1,
        }),
      ]);
      return {
        ipBlocks: byBlockedDesc(ip),
        phoneBlocks: byBlockedDesc(phone),
      };
    };
    const tenantId = getTenantContext()?.tenantId;
    const repo = this.drizzleCrud;
    const { ipBlocks, phoneBlocks } = drizzle
      ? await drizzle.repository.listEntries(
          drizzle.tenantId,
          ipWhere.id === undefined,
          phoneWhere.id === undefined,
          needle,
        )
      : await (shadowReadOrNull(
          this.shadow,
          'blocked-entries.crud',
          tenantId,
          prismaLeg,
          repo && tenantId
            ? () =>
                repo.listEntries(
                  tenantId,
                  ipWhere.id === undefined,
                  phoneWhere.id === undefined,
                  needle,
                )
            : null,
        ) ?? prismaLeg());

    if (
      ipBlocks.length > BLOCKED_ENTRIES_LIST_CAP ||
      phoneBlocks.length > BLOCKED_ENTRIES_LIST_CAP
    ) {
      this.logger.warn(
        `blocked-entries list truncated at ${BLOCKED_ENTRIES_LIST_CAP} per type ` +
          `(ip=${ipBlocks.length}, phone=${phoneBlocks.length}); narrow with search/type`,
      );
    }
    let entries = [
      ...ipBlocks.slice(0, BLOCKED_ENTRIES_LIST_CAP).map((b) => ({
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
      ...phoneBlocks.slice(0, BLOCKED_ENTRIES_LIST_CAP).map((b) => ({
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

    const drizzle = this.drizzle();
    if (drizzle) {
      return dto.type === 'ip'
        ? drizzle.repository.createIpBlock(drizzle.tenantId, {
            ip: dto.value,
            blockType,
            reason: dto.reason,
            blockedBy: dto.blockedBy,
          })
        : drizzle.repository.createPhoneBlock(drizzle.tenantId, {
            phone: normalizePhone(dto.value) || dto.value,
            reason: dto.reason,
            blockedBy: dto.blockedBy,
          });
    }

    if (dto.type === 'ip') {
      const existing = await this.prisma.blockedIp.findFirst({
        where: { ip: dto.value },
      });
      if (existing && existing.isActive) {
        return this.prisma.blockedIp.update({
          where: { tenantId_ip: tenantCompound({ ip: dto.value }) },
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
        where: { tenantId_ip: tenantCompound({ ip: dto.value }) },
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
          where: { tenantId_phone: tenantCompound({ phone }) },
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
        where: { tenantId_phone: tenantCompound({ phone }) },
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

    const drizzle = this.drizzle();
    if (drizzle) {
      return type === 'ip'
        ? drizzle.repository.createAutoIpBlock(drizzle.tenantId, {
            ip: value,
            blockType,
            expiresAt,
          })
        : drizzle.repository.createAutoPhoneBlock(drizzle.tenantId, {
            phone: normalizePhone(value) || value,
            expiresAt,
          });
    }

    if (type === 'ip') {
      const existing = await this.prisma.blockedIp.findFirst({
        where: { ip: value },
      });
      if (existing?.whitelisted) return null;
      if (existing && existing.isActive) {
        return this.prisma.blockedIp.update({
          where: { tenantId_ip: tenantCompound({ ip: value }) },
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
        where: { tenantId_ip: tenantCompound({ ip: value }) },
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
          where: { tenantId_phone: tenantCompound({ phone }) },
          data: {
            autoBlocked: true,
            expiresAt,
            blockedAt: new Date(),
            isActive: true,
          },
        });
      }
      return this.prisma.blockedPhone.upsert({
        where: { tenantId_phone: tenantCompound({ phone }) },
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
    const drizzle = this.drizzle();
    if (drizzle && (type === 'ip' || type === 'phone')) {
      const found = await drizzle.repository.unblock(
        drizzle.tenantId,
        type,
        id,
      );
      if (!found) {
        throw new NotFoundException(
          type === 'ip'
            ? `Blocked IP ${id} not found`
            : `Blocked phone ${id} not found`,
        );
      }
      return;
    }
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
    const drizzle = this.drizzle();
    if (drizzle && (type === 'ip' || type === 'phone')) {
      const found = await drizzle.repository.toggleWhitelist(
        drizzle.tenantId,
        type,
        id,
      );
      if (!found) {
        throw new NotFoundException(
          type === 'ip'
            ? `Blocked IP ${id} not found`
            : `Blocked phone ${id} not found`,
        );
      }
      return;
    }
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
    const drizzle = this.drizzle();
    if (drizzle) {
      return drizzle.repository.findLiveBlockedIp(
        drizzle.tenantId,
        ip,
        'full',
        new Date(),
      );
    }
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
    const drizzle = this.drizzle();
    if (drizzle) {
      return drizzle.repository.findLiveBlockedIp(
        drizzle.tenantId,
        ip,
        'order',
        new Date(),
      );
    }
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
    const drizzle = this.drizzle();
    if (drizzle) {
      return drizzle.repository.findLiveBlockedPhone(
        drizzle.tenantId,
        normalized,
        new Date(),
      );
    }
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
   * (The Drizzle leg carries tenant_id = $1 explicitly, as every
   * converted query does — same row set, defence in depth.)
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
    const drizzle = this.drizzle();
    const phones = new Set<string>();
    let skip = 0;
    while (phones.size < cap) {
      const take = cap - phones.size;
      const rows = drizzle
        ? await drizzle.repository.listBlockedPhonePage(
            drizzle.tenantId,
            now,
            skip,
            take,
          )
        : await this.prisma.blockedPhone.findMany({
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
    const drizzle = this.drizzle();
    if (drizzle) {
      return drizzle.repository.countPhoneOrders(
        drizzle.tenantId,
        normalized,
        since,
      );
    }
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
      // Selection per tenant, inside runPerTenant's context; the
      // restore-write checks stay on Prisma on both paths and keep
      // their exact positions between the two expire legs.
      const drizzle = this.drizzle();
      if (drizzle) {
        await drizzle.repository.expireIps(drizzle.tenantId, now);
      } else {
        await this.prisma.blockedIp.updateMany({
          where: { isActive: true, expiresAt: { lte: now } },
          data: { isActive: false },
        });
      }

      if (await this.prisma.isRestoreWriteBlocked()) return;

      if (drizzle) {
        await drizzle.repository.expirePhones(drizzle.tenantId, now);
      } else {
        await this.prisma.blockedPhone.updateMany({
          where: { isActive: true, expiresAt: { lte: now } },
          data: { isActive: false },
        });
      }
    });
  }
}
