import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import type { AssignStaffDto, CreateEntityDto, CreateShowroomDto, TerminalDto, UpdateEntityDto, UpdateShowroomDto, UpdateTerminalDto } from './channel-entities.dto';
import { MESSAGING_PLATFORMS } from './channel-entities.dto';

const blank = (v: unknown) => (v === undefined ? undefined : v === '' || v === null ? null : v);
function clean<T extends object>(dto: T, keys: string[]) {
  const out: Record<string, unknown> = {};
  for (const k of keys) { const v = (dto as any)[k]; if (v !== undefined) out[k] = blank(v); }
  return out as any;
}
export function slugify(name: string) {
  return name.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'showroom';
}

@Injectable()
export class ChannelEntitiesService {
  constructor(private readonly prisma: PrismaService) {}

  // ── Messaging / Phone entities ──
  listEntities(channel?: string) {
    return this.prisma.salesChannelEntity.findMany({
      where: channel ? { channel } : {},
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
    });
  }
  async createEntity(dto: CreateEntityDto) {
    if (dto.channel === 'MESSAGING' && dto.platform && !(MESSAGING_PLATFORMS as readonly string[]).includes(dto.platform))
      throw new BadRequestException('Unknown messaging platform');
    return this.prisma.salesChannelEntity.create({ data: clean(dto, ['channel','platform','name','username','link','phone','address','note','logoUrl','icon','isActive']) });
  }
  async updateEntity(id: string, dto: UpdateEntityDto) {
    await this.mustEntity(id);
    return this.prisma.salesChannelEntity.update({ where: { id }, data: clean(dto, ['platform','name','username','link','phone','address','note','logoUrl','icon','isActive']) });
  }
  async removeEntity(id: string) {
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
  async listShowrooms() {
    const rows = await this.prisma.warehouse.findMany({
      where: { type: 'showroom' },
      orderBy: { createdAt: 'asc' },
      include: {
        posStaff: { include: { user: { select: { id: true, firstName: true, lastName: true, email: true, role: true } } } },
        posTerminals: { orderBy: { createdAt: 'asc' } },
        posSessions: { where: { status: 'open' }, select: { id: true, cashierId: true, openedAt: true } },
      },
    });
    const start = new Date(); start.setHours(0, 0, 0, 0);
    return Promise.all(rows.map(async (w) => {
      const agg = await this.prisma.order.aggregate({
        where: { showroomId: w.id, createdAt: { gte: start } },
        _count: true, _sum: { total: true },
      });
      return { ...w, ordersToday: agg._count, salesToday: Number(agg._sum.total ?? 0) };
    }));
  }
  listWarehouses() {
    return this.prisma.warehouse.findMany({ where: { isActive: true }, orderBy: { name: 'asc' }, select: { id: true, name: true, type: true, city: true } });
  }
  async createShowroom(dto: CreateShowroomDto) {
    const data = clean(dto, ['name','address','city','phone','hours','logoUrl']);
    if (dto.warehouseId) {
      const wh = await this.prisma.warehouse.findFirst({ where: { id: dto.warehouseId } });
      if (!wh) throw new NotFoundException('Warehouse not found');
      return this.prisma.warehouse.update({ where: { id: wh.id }, data: { ...data, type: 'showroom', isActive: true } });
    }
    let slug = slugify(dto.name); let n = 2;
    while (await this.prisma.warehouse.findFirst({ where: { slug } })) slug = `${slugify(dto.name)}-${n++}`;
    return this.prisma.warehouse.create({ data: { ...data, slug, type: 'showroom' } });
  }
  async updateShowroom(id: string, dto: UpdateShowroomDto) {
    await this.mustShowroom(id);
    return this.prisma.warehouse.update({ where: { id }, data: clean(dto, ['name','address','city','phone','hours','logoUrl','isActive']) });
  }
  private async mustShowroom(id: string) {
    const w = await this.prisma.warehouse.findFirst({ where: { id, type: 'showroom' } });
    if (!w) throw new NotFoundException('Showroom not found');
    return w;
  }

  // ── Staff multi-role ──
  staffCandidates() {
    return this.prisma.userProfile.findMany({
      where: { status: 'active' },
      orderBy: [{ firstName: 'asc' }],
      select: { id: true, firstName: true, lastName: true, email: true, role: true },
    });
  }
  async assignStaff(showroomId: string, dto: AssignStaffDto) {
    await this.mustShowroom(showroomId);
    const user = await this.prisma.userProfile.findFirst({ where: { id: dto.userId } });
    if (!user) throw new NotFoundException('User not found');
    const roles = [...new Set(dto.roles)];
    return this.prisma.posShowroomStaff.upsert({
      where: { showroomId_userId: { showroomId, userId: dto.userId } },
      create: { showroomId, userId: dto.userId, roles },
      update: { roles },
      include: { user: { select: { id: true, firstName: true, lastName: true, email: true, role: true } } },
    });
  }
  async removeStaff(showroomId: string, userId: string) {
    await this.mustShowroom(showroomId);
    await this.prisma.posShowroomStaff.deleteMany({ where: { showroomId, userId } });
    return { message: 'Staff removed' };
  }

  // ── Terminals ──
  async createTerminal(showroomId: string, dto: TerminalDto) {
    await this.mustShowroom(showroomId);
    return this.prisma.posTerminal.create({ data: { showroomId, ...clean(dto, ['name','device','printer','cashDrawer','barcodeScanner','cardMachine','offlineSelling','shift','isActive']) } });
  }
  async updateTerminal(showroomId: string, id: string, dto: UpdateTerminalDto) {
    const t = await this.prisma.posTerminal.findFirst({ where: { id, showroomId } });
    if (!t) throw new NotFoundException('Terminal not found');
    return this.prisma.posTerminal.update({ where: { id }, data: clean(dto, ['name','device','printer','cashDrawer','barcodeScanner','cardMachine','offlineSelling','shift','isActive']) });
  }
  async removeTerminal(showroomId: string, id: string) {
    const t = await this.prisma.posTerminal.findFirst({ where: { id, showroomId } });
    if (!t) throw new NotFoundException('Terminal not found');
    await this.prisma.posTerminal.delete({ where: { id } });
    return { message: 'Terminal deleted' };
  }

  // ── Report + overview ──
  async showroomReport(showroomId: string, from?: string, to?: string, staffId?: string) {
    await this.mustShowroom(showroomId);
    const createdAt: any = {};
    if (from) createdAt.gte = new Date(from);
    if (to) createdAt.lte = new Date(to);
    const where: any = { showroomId, ...(Object.keys(createdAt).length ? { createdAt } : {}) };
    if (staffId) where.posSession = { cashierId: staffId };
    const orders = await this.prisma.order.findMany({
      where, orderBy: { createdAt: 'desc' }, take: 500,
      select: { id: true, displayId: true, total: true, createdAt: true, posSession: { select: { cashierId: true } } },
    });
    const sales = orders.reduce((a, o) => a + Number(o.total), 0);
    const byStaff = new Map<string, { staffId: string; orders: number; sales: number }>();
    for (const o of orders) {
      const k = o.posSession?.cashierId ?? 'unknown';
      const r = byStaff.get(k) ?? { staffId: k, orders: 0, sales: 0 };
      r.orders++; r.sales += Number(o.total); byStaff.set(k, r);
    }
    return { orders: orders.length, sales, avgOrder: orders.length ? sales / orders.length : 0,
      rows: orders.map(o => ({ id: o.id, displayId: o.displayId, total: Number(o.total), createdAt: o.createdAt, staffId: o.posSession?.cashierId ?? null })),
      byStaff: [...byStaff.values()] };
  }
  async overview() {
    const start = new Date(); start.setHours(0, 0, 0, 0);
    const [stores, showrooms, messaging, phone, ordersToday] = await Promise.all([
      this.prisma.store.findMany({ where: { kind: { not: 'NATIVE' } }, select: { status: true, healthState: true } }),
      this.prisma.warehouse.count({ where: { type: 'showroom', isActive: true } }),
      this.prisma.salesChannelEntity.count({ where: { channel: 'MESSAGING', isActive: true } }),
      this.prisma.salesChannelEntity.count({ where: { channel: 'PHONE_CALL', isActive: true } }),
      this.prisma.order.groupBy({ by: ['channel'], where: { createdAt: { gte: start } }, _count: true, _sum: { total: true } }),
    ]);
    return {
      website: { total: stores.length, connected: stores.filter(s => s.status === 'CONNECTED').length,
        problems: stores.filter(s => s.status !== 'CONNECTED' || s.healthState === 'ERROR' || s.healthState === 'ATTENTION_REQUIRED').length },
      pos: { showrooms }, messaging: { entities: messaging }, phone: { entities: phone },
      ordersToday: ordersToday.map(o => ({ channel: o.channel, orders: o._count, sales: Number(o._sum.total ?? 0) })),
    };
  }
}
