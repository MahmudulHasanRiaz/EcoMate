import {
  BadRequestException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import {
  SHADOW_COMPARE,
  shadowReadOrNull,
  type ShadowCompareService,
} from '../database/shadow';
import {
  ChannelEntitiesDrizzleRepository,
  selectChannelEntitiesReads,
  selectChannelEntitiesDayClose,
  selectChannelEntitiesWrites,
} from './channel-entities-drizzle.repository';
import { UnknownClosureError } from '../database/flags';
import { Prisma } from '@prisma/client';
import {
  CentralAuthClient,
  mapOrgRoleToUserRole,
} from '../auth/central-auth.client';
import type { UserRole } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import type {
  AssignStaffDto,
  CreateEntityDto,
  CreateShowroomDto,
  DayCloseDto,
  TerminalDto,
  TerminalHeartbeatDto,
  UpdateEntityDto,
  UpdateShowroomDto,
  UpdateTerminalDto,
} from './channel-entities.dto';
import { MESSAGING_PLATFORMS } from './channel-entities.dto';
import { dedupedIssueCountsByStore } from '../stores/sync/issue-message';
import {
  dhakaDateString,
  dhakaDayRange,
  startOfDhakaDay,
} from '../common/utils/dhaka-time';
import { ChannelProfilePictureService } from '../inbox/channel-profile-picture.service';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';

const blank = (v: unknown) =>
  v === undefined ? undefined : v === '' || v === null ? null : v;
function clean<T extends object>(dto: T, keys: string[]) {
  const out: Record<string, unknown> = {};
  for (const k of keys) {
    const v = (dto as any)[k];
    if (v !== undefined) out[k] = blank(v);
  }
  return out as any;
}
export function slugify(name: string) {
  return (
    name
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '') || 'showroom'
  );
}

/**
 * Is a showroom inside its stated hours right now (Asia/Dhaka)?
 * Single source for listShowrooms().isOpenNow and overview().pos.openNow
 * — the two must never diverge. Absent/unparseable hours = open (no
 * stated restriction). Handles 12h ("9 AM - 9 PM", "9-5 PM") and 24h
 * ("09:00-21:00") ranges and overnight ranges ("8 PM - 2 AM").
 * `now` is injectable for tests.
 */
export function isOpenNowHours(
  hours?: string | null,
  now: Date = new Date(),
): boolean {
  if (!hours) return true;
  const m = hours.match(
    /(\d{1,2})(?::(\d{2}))?\s*(AM|PM)?\s*[-\u2013\u2014]\s*(\d{1,2})(?::(\d{2}))?\s*(AM|PM)?/i,
  );
  if (!m) return true;
  const toMin = (
    h: string,
    mm: string | undefined,
    ap: string | undefined,
  ): number | null => {
    const hour = Number(h);
    const minute = Number(mm ?? 0);
    if (minute > 59) return null;
    if (ap) {
      if (hour < 1 || hour > 12) return null;
      return ((hour % 12) + (ap.toUpperCase() === 'PM' ? 12 : 0)) * 60 + minute;
    }
    if (hour > 24 || (hour === 24 && minute > 0)) return null;
    return (hour % 24) * 60 + minute;
  };
  // One-sided meridiem ("9-5 PM", "1-5 PM", "9 AM-5", "8 PM-2"): the
  // bare side shares the stated meridiem when its hour is on the same
  // side of the range, otherwise it flips (9 AM-5 PM, 8 PM-2 AM).
  const flip = (ap: string) => (ap.toUpperCase() === 'PM' ? 'AM' : 'PM');
  const startAp =
    m[3] ??
    (m[6] && Number(m[1]) <= 12
      ? Number(m[1]) % 12 < Number(m[4]) % 12
        ? m[6]
        : flip(m[6])
      : undefined);
  const endAp =
    m[6] ??
    (m[3] && Number(m[4]) <= 12
      ? Number(m[4]) % 12 > Number(m[1]) % 12
        ? m[3]
        : flip(m[3])
      : undefined);
  const from = toMin(m[1], m[2], startAp);
  const to = toMin(m[4], m[5], endAp);
  if (from === null || to === null) return true;
  if (from === to) return true; // e.g. "12 AM - 12 AM" = 24h
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Dhaka',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);
  const nowMin =
    Number(parts.find((x) => x.type === 'hour')?.value ?? 0) * 60 +
    Number(parts.find((x) => x.type === 'minute')?.value ?? 0);
  return to > from
    ? nowMin >= from && nowMin < to
    : nowMin >= from || nowMin < to;
}
@Injectable()
export class ChannelEntitiesService {
  constructor(
    private readonly prisma: PrismaService,
    // Identity collapse (2026-12-07): UserProfile stores no role —
    // display roles come from one bulk org-membership call.
    @Optional()
    private readonly centralAuth?: CentralAuthClient,
    @Optional()
    private readonly profilePictures?: ChannelProfilePictureService,
    // Drizzle read path (packet12-B, 'channel-entities.reads', flag-off).
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional() @Inject(CLOSURE_FLAGS) private flags?: ClosureFlagsService,
    @Optional()
    @Inject(SHADOW_COMPARE)
    private shadow?: ShadowCompareService,
  ) {
    this.drizzleReads = database
      ? new ChannelEntitiesDrizzleRepository(database)
      : undefined;
  }
  private readonly drizzleReads?: ChannelEntitiesDrizzleRepository;
  private drizzleRead() {
    return selectChannelEntitiesReads(this.flags, this.drizzleReads);
  }
  /**
   * Dual-path write selection (packet18-D): 'channel-entities.writes'
   * via DRIZZLE_CLOSURES / DRIZZLE_CLOSURE_CHANNEL_ENTITIES_WRITES
   * (+ optional _TENANTS cohort), gated by DRIZZLE_DATABASE_ENABLED.
   * Default off = Prisma; rollback is flipping the flag off.
   * Registry entry + env companions land in the packet18
   * integration packet. dayClose stays Prisma-pinned (money
   * arithmetic) whichever path serves the other writes.
   */
  private drizzleWrite() {
    return selectChannelEntitiesWrites(this.flags, this.drizzleReads);
  }

  /**
   * Central-id → display role for the current org, from one bulk
   * membership call. Fail-soft: without the client (unit specs) the
   * map is empty and callers fall back to 'employee'/'customer'.
   */
  private async memberRoles(): Promise<Map<string, UserRole>> {
    const roles = new Map<string, UserRole>();
    if (!this.centralAuth) return roles;
    const members = await this.centralAuth.listOrganizationMembersInternal(
      this.centralAuth.resolveTenantIdForOrg(),
    );
    for (const m of members) {
      const role = mapOrgRoleToUserRole(m.role);
      if (role) roles.set(m.userId, role);
    }
    return roles;
  }

  // ── Messaging / Phone entities ──
  /** Phone Call is a built-in channel: auto-create its default entity
   *  from the store phone so the menu/page is never empty for a tenant
   *  that has a number on file (ZAMMAM 2026-12-14). Idempotent. */
  async ensureDefaultPhoneEntity() {
    // Fail-soft on both paths (Prisma legs each .catch(() => null)):
    // a writes-path failure must never break listing/overview. An
    // unregistered closure key still throws (dev/test) so the
    // missing registry entry cannot hide behind the fail-soft.
    let drizzle: ReturnType<typeof this.drizzleWrite> = null;
    try {
      drizzle = this.drizzleWrite();
    } catch (err) {
      if (err instanceof UnknownClosureError) throw err;
      return;
    }
    if (drizzle) {
      await drizzle.repository
        .ensureDefaultPhoneEntity(drizzle.tenantId)
        .catch(() => null);
      return;
    }
    const existing = await this.prisma.salesChannelEntity
      .findFirst?.({
        where: { channel: 'PHONE_CALL' },
        select: { id: true },
      })
      ?.catch(() => null);
    if (existing) return;
    const setting = await (this.prisma as any).systemSetting
      ?.findFirst?.({
        where: { key: 'store_phone' },
        select: { value: true },
      })
      .catch(() => null);
    const phone =
      typeof setting?.value === 'string' ? setting.value.trim() : '';
    if (!phone) return;
    await this.prisma.salesChannelEntity
      .create({
        data: {
          channel: 'PHONE_CALL',
          platform: null,
          name: 'Phone Call',
          phone,
        },
      })
      .catch(() => null);
  }
  async listEntities(channel?: string) {
    if (!channel || channel === 'PHONE_CALL')
      await this.ensureDefaultPhoneEntity();
    // Already-connected accounts get their provider profile picture as
    // the default logo (Boss 2026-12-16) — backfill before listing so
    // this first Messaging list already shows pictures, not letters.
    // Best-effort + throttled inside the service; manual logos win.
    if (this.profilePictures && channel !== 'PHONE_CALL') {
      try {
        await this.profilePictures.backfillTenant(requireTenantId());
      } catch {
        // No tenant context (unit harness) / provider down: list as-is.
      }
    }
    const d = this.drizzleRead();
    if (d) return d.repository.listEntities(d.tenantId, channel);
    // Packet50-G shadow (OFF): compare the pure list read only;
    // ensure-default/backfill write legs above never dual-execute.
    const tenantId = getTenantContext()?.tenantId;
    const repo = this.drizzleReads;
    const prismaRead = () =>
      this.prisma.salesChannelEntity.findMany({
        where: channel ? { channel } : {},
        orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
      });
    return (
      shadowReadOrNull(
        this.shadow,
        'channel-entities.reads',
        tenantId,
        prismaRead,
        repo && tenantId ? () => repo.listEntities(tenantId, channel) : null,
      ) ?? prismaRead()
    );
  }
  async createEntity(dto: CreateEntityDto) {
    if (!dto.name?.trim()) throw new BadRequestException('Name is required');
    if (dto.channel === 'MESSAGING') {
      if (
        !dto.platform ||
        !(MESSAGING_PLATFORMS as readonly string[]).includes(dto.platform)
      )
        throw new BadRequestException('Select a messaging platform');
      if (
        dto.platform === 'whatsapp'
          ? !dto.phone?.trim()
          : !dto.username?.trim() && !dto.link?.trim()
      )
        throw new BadRequestException(
          dto.platform === 'whatsapp'
            ? 'WhatsApp number is required'
            : 'Username or profile link is required',
        );
    }
    if (dto.channel === 'PHONE_CALL' && !dto.phone?.trim())
      throw new BadRequestException('Phone number is required');
    const data = {
      ...clean(dto, [
        'channel',
        'platform',
        'name',
        'username',
        'link',
        'phone',
        'address',
        'note',
        'logoUrl',
        'icon',
        'isActive',
      ]),
      ...(dto.channel === 'PHONE_CALL' ? { platform: null } : {}),
    };
    const drizzle = this.drizzleWrite();
    if (drizzle) return drizzle.repository.createEntity(drizzle.tenantId, data);
    return this.prisma.salesChannelEntity.create({ data });
  }
  async updateEntity(id: string, dto: UpdateEntityDto) {
    const buildData = (current: any) => {
      const merged = { ...current, ...dto };
      if (!merged.name?.trim())
        throw new BadRequestException('Name is required');
      if (merged.channel === 'PHONE_CALL' && !merged.phone?.trim())
        throw new BadRequestException('Phone number is required');
      if (
        merged.channel === 'MESSAGING' &&
        merged.platform === 'whatsapp' &&
        !merged.phone?.trim()
      )
        throw new BadRequestException('WhatsApp number is required');
      return {
        ...clean(dto, [
          'platform',
          'name',
          'username',
          'link',
          'phone',
          'address',
          'note',
          'logoUrl',
          'icon',
          'isActive',
        ]),
        ...(merged.channel === 'PHONE_CALL' ? { platform: null } : {}),
      };
    };
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      return drizzle.repository.updateEntity(drizzle.tenantId, id, buildData);
    }
    const current = await this.mustEntity(id);
    return this.prisma.salesChannelEntity.update({
      where: { id },
      data: buildData(current),
    });
  }
  async removeEntity(id: string) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      await drizzle.repository.removeEntity(drizzle.tenantId, id);
      return { message: 'Entity deleted' };
    }
    await this.mustEntity(id);
    await this.prisma.salesChannelEntity.delete({ where: { id } });
    return { message: 'Entity deleted' };
  }
  private async mustEntity(id: string) {
    const e = await this.prisma.salesChannelEntity.findFirst({ where: { id } });
    if (!e) throw new NotFoundException('Channel entity not found');
    return e;
  }

  // ── POS showrooms (= Warehouse type showroom) ──
  private staffWithRoles(posStaff: any[], roles: Map<string, UserRole>) {
    return posStaff.map((s) => ({
      ...s,
      user: s.user
        ? {
            ...s.user,
            role: s.user.betterAuthUserId
              ? (roles.get(s.user.betterAuthUserId) ?? 'employee')
              : 'employee',
          }
        : s.user,
    }));
  }
  async listShowrooms() {
    const d = this.drizzleRead();
    if (d) {
      const rows = await d.repository.listShowrooms(
        d.tenantId,
        startOfDhakaDay(),
      );
      const roles = await this.memberRoles();
      return rows.map((w) => ({
        ...w,
        posStaff: this.staffWithRoles(w.posStaff, roles),
        isOpenNow: w.isActive && isOpenNowHours(w.hours),
      }));
    }
    const rows = await this.prisma.warehouse.findMany({
      where: { type: 'showroom' },
      orderBy: { createdAt: 'asc' },
      include: {
        posStaff: {
          include: {
            user: {
              select: {
                id: true,
                firstName: true,
                lastName: true,
                email: true,
                betterAuthUserId: true,
              },
            },
          },
        },
        posTerminals: { orderBy: { createdAt: 'asc' } },
        posSessions: {
          where: { status: 'open' },
          select: {
            id: true,
            cashierId: true,
            openedAt: true,
            terminalId: true,
          },
        },
      },
    });
    const roles = await this.memberRoles();
    const start = startOfDhakaDay();
    // Audit round2-B: one groupBy for every showroom instead of one
    // aggregate query per showroom (N+1 on the POS list).
    const todayByShowroom = new Map(
      (
        rows.length
          ? await this.prisma.order.groupBy({
              by: ['showroomId'],
              where: {
                showroomId: { in: rows.map((w) => w.id) },
                createdAt: { gte: start },
              },
              _count: { _all: true },
              _sum: { total: true },
            })
          : []
      ).map((g) => [g.showroomId, g]),
    );
    return rows.map((w) => {
      const agg = todayByShowroom.get(w.id);
      return {
        ...w,
        // Identity collapse: role comes from org membership, not the
        // profile row. Assigned POS staff fall back to 'employee'.
        posStaff: this.staffWithRoles(w.posStaff, roles),
        isOpenNow: w.isActive && isOpenNowHours(w.hours),
        ordersToday: agg?._count._all ?? 0,
        salesToday: Number(agg?._sum.total ?? 0),
      };
    });
  }
  listWarehouses() {
    const d = this.drizzleRead();
    if (d) return d.repository.listWarehouses(d.tenantId);
    return this.prisma.warehouse.findMany({
      where: { isActive: true },
      orderBy: { name: 'asc' },
      select: { id: true, name: true, type: true, city: true },
    });
  }
  async createShowroom(dto: CreateShowroomDto) {
    const data = clean(dto, [
      'name',
      'address',
      'city',
      'phone',
      'hours',
      'logoUrl',
    ]);
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      return drizzle.repository.createShowroom(
        drizzle.tenantId,
        data,
        dto.warehouseId,
        slugify(dto.name),
      );
    }
    if (dto.warehouseId) {
      const wh = await this.prisma.warehouse.findFirst({
        where: { id: dto.warehouseId },
      });
      if (!wh) throw new NotFoundException('Warehouse not found');
      return this.prisma.warehouse.update({
        where: { id: wh.id },
        data: { ...data, type: 'showroom', isActive: true },
      });
    }
    let slug = slugify(dto.name);
    let n = 2;
    while (await this.prisma.warehouse.findFirst({ where: { slug } }))
      slug = `${slugify(dto.name)}-${n++}`;
    return this.prisma.warehouse.create({
      data: { ...data, slug, type: 'showroom' },
    });
  }
  async updateShowroom(id: string, dto: UpdateShowroomDto) {
    const data = clean(dto, [
      'name',
      'address',
      'city',
      'phone',
      'hours',
      'logoUrl',
      'isActive',
    ]);
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      return drizzle.repository.updateShowroom(drizzle.tenantId, id, data);
    }
    await this.mustShowroom(id);
    return this.prisma.warehouse.update({ where: { id }, data });
  }
  async removeShowroom(id: string) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      return drizzle.repository.removeShowroom(drizzle.tenantId, id);
    }
    const w = await this.mustShowroom(id);
    const [staff, terminals, sessions] = await Promise.all([
      this.prisma.posShowroomStaff.count({ where: { showroomId: id } }),
      this.prisma.posTerminal.count({ where: { showroomId: id } }),
      this.prisma.posSession.count({
        where: { showroomId: id, status: 'open' },
      }),
    ]);
    if (sessions > 0)
      throw new BadRequestException(
        'Close open POS sessions before deleting this showroom',
      );
    if (staff || terminals) {
      await this.prisma.warehouse.update({
        where: { id },
        data: { isActive: false },
      });
      return { message: 'Showroom closed', closed: true, name: w.name };
    }
    await this.prisma.warehouse.update({
      where: { id },
      data: { type: 'storage', isActive: false },
    });
    return { message: 'Showroom deleted', closed: false, name: w.name };
  }
  private async mustShowroom(id: string) {
    const w = await this.prisma.warehouse.findFirst({
      where: { id, type: 'showroom' },
    });
    if (!w) throw new NotFoundException('Showroom not found');
    return w;
  }

  // ── Staff multi-role ──
  async staffCandidates() {
    const d = this.drizzleRead();
    const users = d
      ? await d.repository.staffCandidates(d.tenantId)
      : await this.prisma.userProfile.findMany({
          where: { status: 'active' },
          orderBy: [{ firstName: 'asc' }],
          select: {
            id: true,
            firstName: true,
            lastName: true,
            email: true,
            betterAuthUserId: true,
          },
        });
    const roles = await this.memberRoles();
    // Identity collapse: role comes from org membership; a profile
    // with no membership is a customer.
    return users.map((u) => ({
      ...u,
      role: u.betterAuthUserId
        ? (roles.get(u.betterAuthUserId) ?? 'customer')
        : 'customer',
    }));
  }
  async assignStaff(showroomId: string, dto: AssignStaffDto) {
    const roles = [...new Set(dto.roles)];
    const drizzle = this.drizzleWrite();
    const assigned = drizzle
      ? await drizzle.repository.assignStaff(
          drizzle.tenantId,
          showroomId,
          dto.userId,
          roles,
        )
      : await this.assignStaffPrisma(showroomId, dto, roles);
    const memberRoles = await this.memberRoles();
    return {
      ...assigned,
      user: assigned.user
        ? {
            ...assigned.user,
            role: assigned.user.betterAuthUserId
              ? (memberRoles.get(assigned.user.betterAuthUserId) ?? 'employee')
              : 'employee',
          }
        : assigned.user,
    };
  }
  private async assignStaffPrisma(
    showroomId: string,
    dto: AssignStaffDto,
    roles: string[],
  ) {
    await this.mustShowroom(showroomId);
    const user = await this.prisma.userProfile.findFirst({
      where: { id: dto.userId },
    });
    if (!user) throw new NotFoundException('User not found');
    return this.prisma.posShowroomStaff.upsert({
      where: { showroomId_userId: { showroomId, userId: dto.userId } },
      create: { showroomId, userId: dto.userId, roles },
      update: { roles },
      include: {
        user: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            email: true,
            betterAuthUserId: true,
          },
        },
      },
    });
  }
  async removeStaff(showroomId: string, userId: string) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      await drizzle.repository.removeStaff(
        drizzle.tenantId,
        showroomId,
        userId,
      );
      return { message: 'Staff removed' };
    }
    await this.mustShowroom(showroomId);
    await this.prisma.posShowroomStaff.deleteMany({
      where: { showroomId, userId },
    });
    return { message: 'Staff removed' };
  }

  // ── Terminals ──
  async createTerminal(showroomId: string, dto: TerminalDto) {
    const data = clean(dto, [
      'name',
      'device',
      'printer',
      'cashDrawer',
      'barcodeScanner',
      'cardMachine',
      'offlineSelling',
      'shift',
      'isActive',
    ]);
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      return drizzle.repository.createTerminal(
        drizzle.tenantId,
        showroomId,
        data,
      );
    }
    await this.mustShowroom(showroomId);
    return this.prisma.posTerminal.create({ data: { showroomId, ...data } });
  }
  async updateTerminal(showroomId: string, id: string, dto: UpdateTerminalDto) {
    const data = clean(dto, [
      'name',
      'device',
      'printer',
      'cashDrawer',
      'barcodeScanner',
      'cardMachine',
      'offlineSelling',
      'shift',
      'isActive',
    ]);
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      return drizzle.repository.updateTerminal(
        drizzle.tenantId,
        showroomId,
        id,
        data,
      );
    }
    const t = await this.prisma.posTerminal.findFirst({
      where: { id, showroomId },
    });
    if (!t) throw new NotFoundException('Terminal not found');
    return this.prisma.posTerminal.update({ where: { id }, data });
  }
  async removeTerminal(showroomId: string, id: string) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      await drizzle.repository.removeTerminal(drizzle.tenantId, showroomId, id);
      return { message: 'Terminal deleted' };
    }
    const t = await this.prisma.posTerminal.findFirst({
      where: { id, showroomId },
    });
    if (!t) throw new NotFoundException('Terminal not found');
    await this.prisma.posTerminal.delete({ where: { id } });
    return { message: 'Terminal deleted' };
  }

  // ── Report + overview ──
  async showroomReport(
    showroomId: string,
    from?: string,
    to?: string,
    staffId?: string,
    payment?: string,
  ) {
    const d = this.drizzleRead();
    if (d) {
      if (!(await d.repository.showroomGuard(d.tenantId, showroomId)))
        throw new NotFoundException('Showroom not found');
      const data = await d.repository.showroomReportData(
        d.tenantId,
        showroomId,
        { from, to, staffId, payment },
      );
      return this.shapeShowroomReport(data);
    }
    await this.mustShowroom(showroomId);
    const createdAt: any = {};
    if (from) createdAt.gte = new Date(from);
    if (to) createdAt.lte = new Date(to);
    const where: any = {
      showroomId,
      ...(Object.keys(createdAt).length ? { createdAt } : {}),
    };
    if (staffId) where.posSession = { cashierId: staffId };
    if (payment)
      where.payments = { some: { gatewayCode: payment, status: 'PAID' } };
    // Slice C (2026-12-07): sales / byStaff / byDay used to be reduced from
    // a take:500 row window, so any showroom with >500 orders in range
    // reported WRONG totals. Totals now come from exact aggregates over the
    // full `where` (aggregate + groupBy + one date-bucketed raw query, all
    // RLS-scoped on the same tenant connection as the analytics raw SQL);
    // only the display rows stay capped, with a `truncated` flag so the UI
    // can say the row list — not the KPIs — is a window.
    const [totals, bySession, byDayRows, refundAgg, orders] = await Promise.all(
      [
        this.prisma.order.aggregate({
          where,
          _count: true,
          _sum: { total: true },
        }),
        this.prisma.order.groupBy({
          by: ['posSessionId'],
          where,
          _count: true,
          _sum: { total: true },
        }),
        // Order.createdAt is `timestamp without time zone` storing UTC wall
        // time; pin to UTC, then bucket by the Asia/Dhaka business day
        // (same pattern as analytics revenue-trend). Bare UTC bucketing put
        // 00:00-05:59 Dhaka sales on the previous day.
        this.prisma.$queryRaw<
          { date: string; orders: string; sales: string }[]
        >(Prisma.sql`
        SELECT ((o."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Dhaka')::date::text AS date,
               COUNT(*)::text AS orders, SUM(o.total)::text AS sales
        FROM "Order" o
        WHERE o."showroomId" = ${showroomId}
          ${from ? Prisma.sql`AND o."createdAt" >= ${new Date(from)}` : Prisma.empty}
          ${to ? Prisma.sql`AND o."createdAt" <= ${new Date(to)}` : Prisma.empty}
          ${staffId ? Prisma.sql`AND EXISTS (SELECT 1 FROM "PosSession" ps WHERE ps.id = o."posSessionId" AND ps."cashierId" = ${staffId})` : Prisma.empty}
          ${payment ? Prisma.sql`AND EXISTS (SELECT 1 FROM "Payment" p WHERE p."orderId" = o.id AND p."gatewayCode" = ${payment} AND p.status = 'PAID')` : Prisma.empty}
        GROUP BY ((o."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Dhaka')::date
        ORDER BY date ASC`),
        this.prisma.refund.aggregate({
          where: {
            status: 'completed',
            order: {
              showroomId,
              ...(staffId ? { posSession: { cashierId: staffId } } : {}),
            },
            ...(Object.keys(createdAt).length ? { createdAt } : {}),
          },
          _count: true,
          _sum: { amount: true },
        }),
        this.prisma.order.findMany({
          where,
          orderBy: { createdAt: 'desc' },
          take: 500,
          select: {
            id: true,
            displayId: true,
            total: true,
            createdAt: true,
            posSession: { select: { cashierId: true } },
            payments: {
              where: { status: 'PAID' },
              select: { gatewayCode: true, amount: true },
            },
          },
        }),
      ],
    );
    const sessionIds = bySession
      .map((g) => g.posSessionId)
      .filter(Boolean) as string[];
    const sessions =
      sessionIds.length > 0
        ? await this.prisma.posSession.findMany({
            where: { id: { in: sessionIds } },
            select: { id: true, cashierId: true },
          })
        : [];
    return this.shapeShowroomReport({
      totals,
      bySession,
      byDayRows,
      refundAgg,
      orders,
      sessions,
    });
  }
  private shapeShowroomReport(data: {
    totals: any;
    bySession: any[];
    byDayRows: any[];
    refundAgg: any;
    orders: any[];
    sessions: any[];
  }) {
    const { totals, bySession, byDayRows, refundAgg, orders, sessions } = data;
    const sales = Number(totals._sum.total ?? 0);
    const orderCount = totals._count;
    // groupBy is on the session id; one batched lookup maps sessions to the
    // cashier who ran them (null session = counter sale, 'unknown' as before).
    const cashierBySession = new Map(sessions.map((s) => [s.id, s.cashierId]));
    const byStaff = bySession.map((g) => ({
      staffId: g.posSessionId
        ? (cashierBySession.get(g.posSessionId) ?? 'unknown')
        : 'unknown',
      orders: g._count,
      sales: Number(g._sum.total ?? 0),
    }));
    const byDay = byDayRows.map((r) => ({
      date: r.date,
      orders: Number(r.orders),
      sales: Number(r.sales ?? 0),
    }));
    return {
      orders: orderCount,
      sales,
      avgOrder: orderCount ? sales / orderCount : 0,
      refunds: Number(refundAgg._sum.amount ?? 0),
      refundCount: refundAgg._count,
      truncated: orders.length === 500,
      rows: orders.map((o) => ({
        id: o.id,
        displayId: o.displayId,
        total: Number(o.total),
        createdAt: o.createdAt,
        staffId: o.posSession?.cashierId ?? null,
        paymentMethods: [...new Set(o.payments.map((pay) => pay.gatewayCode))],
      })),
      byStaff,
      byDay,
    };
  }
  async terminalHeartbeat(
    showroomId: string,
    id: string,
    dto: TerminalHeartbeatDto,
  ) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      return drizzle.repository.terminalHeartbeat(
        drizzle.tenantId,
        showroomId,
        id,
        dto.offlineQueueCount,
      );
    }
    const t = await this.prisma.posTerminal.findFirst({
      where: { id, showroomId },
    });
    if (!t) throw new NotFoundException('Terminal not found');
    return this.prisma.posTerminal.update({
      where: { id },
      data: {
        lastSeenAt: new Date(),
        offlineQueueCount: dto.offlineQueueCount ?? t.offlineQueueCount,
      },
    });
  }
  /** Z report for one day: sessions, sales by payment, refunds, cash expected. */
  async dayCloseReport(showroomId: string, date?: string) {
    const d = this.drizzleRead();
    if (d) {
      if (!(await d.repository.showroomGuard(d.tenantId, showroomId)))
        throw new NotFoundException('Showroom not found');
      const day = date ? dhakaDayRange(date).start! : startOfDhakaDay();
      const next = new Date(day.getTime() + 86400000);
      const data = await d.repository.dayCloseData(
        d.tenantId,
        showroomId,
        day,
        next,
      );
      return this.shapeDayClose(day, data);
    }
    await this.mustShowroom(showroomId);
    // Asia/Dhaka business day (audit 2026-12-09): server-local midnight
    // is UTC midnight in production, which bucketed 00:00-05:59 Dhaka
    // sales/refunds into the previous day's Z report.
    const day = date ? dhakaDayRange(date).start! : startOfDhakaDay();
    const next = new Date(day.getTime() + 86400000);
    const range = { gte: day, lt: next };
    const [sessions, orders, refundAgg] = await Promise.all([
      this.prisma.posSession.findMany({
        where: { showroomId, openedAt: range },
        select: {
          id: true,
          cashierId: true,
          terminalId: true,
          status: true,
          openingBalance: true,
          closingBalance: true,
          expectedBalance: true,
          openedAt: true,
          closedAt: true,
        },
      }),
      this.prisma.order.findMany({
        where: { showroomId, createdAt: range },
        select: {
          total: true,
          payments: {
            where: { status: 'PAID' },
            select: { gatewayCode: true, amount: true },
          },
        },
      }),
      this.prisma.refund.aggregate({
        where: { status: 'completed', order: { showroomId }, createdAt: range },
        _count: true,
        _sum: { amount: true },
      }),
    ]);
    return this.shapeDayClose(day, { sessions, orders, refundAgg });
  }
  private shapeDayClose(
    day: Date,
    data: { sessions: any[]; orders: any[]; refundAgg: any },
  ) {
    const { sessions, orders, refundAgg } = data;
    const byPayment = new Map<string, number>();
    for (const o of orders)
      for (const pay of o.payments)
        byPayment.set(
          pay.gatewayCode,
          (byPayment.get(pay.gatewayCode) ?? 0) + Number(pay.amount),
        );
    const opening = sessions.reduce((a, s) => a + Number(s.openingBalance), 0);
    const cash = byPayment.get('cash') ?? 0;
    const refunds = Number(refundAgg._sum.amount ?? 0);
    return {
      date: dhakaDateString(day),
      orders: orders.length,
      sales: orders.reduce((a, o) => a + Number(o.total), 0),
      byPayment: [...byPayment].map(([method, amount]) => ({ method, amount })),
      refunds,
      refundCount: refundAgg._count,
      openingBalance: opening,
      expectedCash: opening + cash - refunds,
      openSessions: sessions.filter((s) => s.status === 'open').length,
      sessions: sessions.map((s) => ({
        ...s,
        openingBalance: Number(s.openingBalance),
        closingBalance:
          s.closingBalance === null ? null : Number(s.closingBalance),
        expectedBalance:
          s.expectedBalance === null ? null : Number(s.expectedBalance),
      })),
    };
  }
  /**
   * Close every still-open session opened that day; returns the Z
   * report. Packet28 dual-path above; Prisma float loop below is
   * the fallback — never split across pools.
   */
  async dayClose(showroomId: string, dto: DayCloseDto) {
    // Packet28 'channel-entities.day-close' (flag OFF): whole
    // closure one tx, exact SQL-numeric expectedBalance; the
    // Z report re-read below is the existing reads path.
    const drizzle = selectChannelEntitiesDayClose(
      this.flags,
      this.drizzleReads,
    );
    if (drizzle) {
      const day = dto.date ? dhakaDayRange(dto.date).start! : startOfDhakaDay();
      const next = new Date(day.getTime() + 86400000);
      const closedSessions = await drizzle.repository.dayClose(
        drizzle.tenantId,
        showroomId,
        day,
        next,
        dto,
      );
      return {
        closedSessions,
        z: await this.dayCloseReport(showroomId, dto.date),
      };
    }
    const z = await this.dayCloseReport(showroomId, dto.date);
    const open = z.sessions.filter((s) => s.status === 'open');
    for (const s of open) {
      const agg = await this.prisma.order.aggregate({
        where: { posSessionId: s.id, paymentStatus: 'PAID' },
        _sum: { total: true },
      });
      await this.prisma.posSession.update({
        where: { id: s.id },
        data: {
          status: 'closed',
          closedAt: new Date(),
          expectedBalance: s.openingBalance + Number(agg._sum.total ?? 0),
          ...(dto.closingBalance !== undefined
            ? { closingBalance: dto.closingBalance }
            : {}),
          ...(dto.notes ? { notes: dto.notes } : {}),
        },
      });
    }
    return {
      closedSessions: open.length,
      z: await this.dayCloseReport(showroomId, dto.date),
    };
  }
  async overview() {
    await this.ensureDefaultPhoneEntity();
    const start = startOfDhakaDay();
    const d = this.drizzleRead();
    if (d) {
      const data = await d.repository.overviewData(d.tenantId, start);
      return this.shapeOverview(data);
    }
    const [
      stores,
      showroomRows,
      messagingRows,
      phoneRows,
      ordersToday,
      terminals,
      openIssues,
    ] = await Promise.all([
      this.prisma.store.findMany({
        where: {},
        select: {
          id: true,
          kind: true,
          name: true,
          status: true,
          healthState: true,
          autoSyncEnabled: true,
          lastError: true,
          lastSyncAt: true,
          createdAt: true,
        },
      }),
      // ALL showrooms, matching listShowrooms() — inactive ones count in
      // the total (shown closed there) but never in openNow.
      this.prisma.warehouse.findMany({
        where: { type: 'showroom' },
        select: { id: true, hours: true, isActive: true },
      }),
      this.prisma.salesChannelEntity.findMany({
        where: { channel: 'MESSAGING' },
        select: { isActive: true },
      }),
      this.prisma.salesChannelEntity.findMany({
        where: { channel: 'PHONE_CALL' },
        select: { isActive: true },
      }),
      this.prisma.order.groupBy({
        by: ['channel'],
        where: { createdAt: { gte: start } },
        _count: true,
        _sum: { total: true },
      }),
      this.prisma.posTerminal.findMany({
        where: { isActive: true },
        select: {
          id: true,
          name: true,
          showroomId: true,
          lastSeenAt: true,
          offlineQueueCount: true,
          showroom: { select: { name: true } },
        },
      }),
      // Deduped count — same identity as the issues list/badge. No row
      // cap: a 500-row window silently truncated the rollup at scale
      // (and disagreed with any uncapped surface). Only the dedupe
      // identity columns are selected, so the full open set is cheap.
      this.prisma.storeSyncIssue
        .findMany({
          where: { status: 'OPEN' },
          select: {
            storeId: true,
            code: true,
            message: true,
            productId: true,
            field: true,
            status: true,
          },
          orderBy: { lastSeenAt: 'desc' },
        })
        .catch(() => []),
    ]);
    const latestRuns =
      stores.length && this.prisma.syncRun?.findMany
        ? await this.prisma.syncRun
            .findMany({
              where: { storeId: { in: stores.map((x: any) => x.id) } },
              orderBy: { startedAt: 'desc' },
              select: { storeId: true, startedAt: true, finishedAt: true },
              take: stores.length * 14,
            })
            .catch(() => [])
        : [];
    return this.shapeOverview({
      stores,
      showroomRows,
      messagingRows,
      phoneRows,
      ordersToday,
      terminals,
      openIssues,
      latestRuns,
    });
  }
  private shapeOverview(data: {
    stores: any[];
    showroomRows: any[];
    messagingRows: any[];
    phoneRows: any[];
    ordersToday: any[];
    terminals: any[];
    openIssues: any[];
    latestRuns: any[];
  }) {
    const {
      stores,
      showroomRows,
      messagingRows,
      phoneRows,
      ordersToday,
      terminals,
      openIssues,
      latestRuns,
    } = data;
    const issueMap = dedupedIssueCountsByStore(openIssues as any[]);
    const lastRunAt = new Map<string, any>();
    for (const r of latestRuns as any[])
      if (!lastRunAt.has(r.storeId))
        lastRunAt.set(r.storeId, r.finishedAt ?? r.startedAt);
    const isStaleSync = (x: any) => {
      const last =
        [x.lastSyncAt, lastRunAt.get(x.id)]
          .filter(Boolean)
          .sort(
            (a: any, b: any) => new Date(b).getTime() - new Date(a).getTime(),
          )[0] ?? null;
      const cutoff = Date.now() - 24 * 60 * 60 * 1000;
      return (
        x.status === 'CONNECTED' &&
        x.autoSyncEnabled !== false &&
        (last
          ? new Date(last).getTime() < cutoff
          : !!x.createdAt && new Date(x.createdAt).getTime() < cutoff)
      );
    };
    const onlineCutoff = Date.now() - 5 * 60000;
    const isOnline = (x: { lastSeenAt: Date | null }) =>
      !!x.lastSeenAt && x.lastSeenAt.getTime() >= onlineCutoff;
    const showrooms = showroomRows.length;
    const messaging = messagingRows.filter((e: any) => e.isActive).length;
    const phone = phoneRows.filter((e: any) => e.isActive).length;
    // Open now: same isOpenNowHours as listShowrooms, inactive never open.
    const openNow = showroomRows.filter(
      (w: any) => w.isActive && isOpenNowHours(w.hours),
    ).length;
    return {
      website: {
        total: stores.length,
        connected: stores.filter((s) => s.status === 'CONNECTED').length,
        openIssues: [...issueMap.values()].reduce((a, b) => a + b, 0),
        problems: stores.filter(
          (s) =>
            (s as any).kind !== 'NATIVE' &&
            (s.status !== 'CONNECTED' ||
              !s.autoSyncEnabled ||
              s.healthState === 'ERROR' ||
              s.healthState === 'ATTENTION_REQUIRED' ||
              (issueMap.get(s.id) ?? 0) > 0 ||
              isStaleSync(s)),
        ).length,
      },
      pos: {
        showrooms,
        openNow,
        terminalsOnline: terminals.filter(isOnline).length,
        terminalsTotal: terminals.length,
        offlineQueue: terminals.reduce((a, x) => a + x.offlineQueueCount, 0),
      },
      messaging: {
        entities: messagingRows.length,
        active: messaging,
        paused: messagingRows.length - messaging,
      },
      phone: {
        entities: phoneRows.length,
        active: phone,
        paused: phoneRows.length - phone,
      },
      attention: [
        ...stores
          .filter(
            (s) =>
              (s as any).kind !== 'NATIVE' &&
              (s.status !== 'CONNECTED' ||
                s.healthState === 'ERROR' ||
                s.healthState === 'ATTENTION_REQUIRED' ||
                !s.autoSyncEnabled ||
                (issueMap.get(s.id) ?? 0) > 0 ||
                isStaleSync(s)),
          )
          .map((s) => ({
            kind: 'store',
            id: s.id,
            title: `${s.name} — ${(issueMap.get(s.id) ?? 0) > 0 ? `${issueMap.get(s.id)} open issue${issueMap.get(s.id) === 1 ? '' : 's'}` : s.status === 'PENDING' ? 'Pending connection' : s.status !== 'CONNECTED' ? 'Disconnected' : !s.autoSyncEnabled ? 'Sync off' : isStaleSync(s) ? 'Stale sync — needs attention' : s.healthState === 'ATTENTION_REQUIRED' ? 'Needs attention' : 'Sync error'}`,
            detail: s.lastError ?? '',
            href: '/op/channels/website?view=issues',
          })),
        ...terminals
          .filter((x) => x.lastSeenAt && !isOnline(x))
          .map((x) => ({
            kind: 'terminal',
            id: x.id,
            title: `${x.name} offline — ${x.showroom.name}`,
            detail: `Last heartbeat ${x.lastSeenAt!.toLocaleString('en-GB', { timeZone: 'Asia/Dhaka' })}${x.offlineQueueCount ? ` · ${x.offlineQueueCount} in offline queue` : ''}`,
            href: '/op/channels/pos',
          })),
      ],
      ordersToday: ordersToday.map((o) => ({
        channel: o.channel,
        orders: o._count,
        sales: Number(o._sum.total ?? 0),
      })),
    };
  }
}
