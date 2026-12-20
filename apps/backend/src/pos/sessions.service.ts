import {
  Injectable,
  BadRequestException,
  NotFoundException,
  Optional,
  Inject,
} from '@nestjs/common';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import {
  PosDrizzleRepository,
  selectPosReads,
  selectPosSessionClose,
  selectPosSessionOpen,
} from './pos-drizzle.repository';
import { PrismaService } from '../prisma/prisma.service';
import { getTenantContext } from '../tenancy/tenant-context';
import {
  SHADOW_COMPARE,
  shadowReadOrNull,
  type ShadowCompareService,
} from '../database/shadow';
import { OpenSessionDto } from './dto/open-session.dto';
import { CloseSessionDto } from './dto/close-session.dto';

@Injectable()
export class SessionsService {
  private readonly drizzleReads?: PosDrizzleRepository;
  constructor(
    private readonly prisma: PrismaService,
    // Drizzle read path (packet11-E, 'pos.reads', flag-off).
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional() @Inject(CLOSURE_FLAGS) private flags?: ClosureFlagsService,
    @Optional() @Inject(SHADOW_COMPARE)
    private shadow?: ShadowCompareService,
  ) {
    this.drizzleReads = database
      ? new PosDrizzleRepository(database)
      : undefined;
  }
  private drizzleRead() {
    return selectPosReads(this.flags, this.drizzleReads);
  }

  async open(dto: OpenSessionDto, cashierId: string) {
    // Packet23-C 'pos.session-open' money closure (flag OFF).
    const money = selectPosSessionOpen(this.flags, this.drizzleReads);
    if (money) {
      return money.repository.openSession(money.tenantId, dto, cashierId);
    }
    const active = await this.prisma.posSession.findFirst({
      where: { cashierId, showroomId: dto.showroomId, status: 'open' },
    });
    if (active) {
      throw new BadRequestException(
        'Active session already exists for this showroom',
      );
    }

    const showroom = await this.prisma.warehouse.findFirst({
      where: { id: dto.showroomId },
    });
    if (!showroom || showroom.type !== 'showroom') {
      throw new BadRequestException('Invalid showroom');
    }

    return this.prisma.posSession.create({
      data: {
        showroomId: dto.showroomId,
        cashierId,
        openingBalance: dto.openingBalance,
      },
      include: { showroom: true },
    });
  }

  async getActive(cashierId: string, showroomId: string) {
    const d = this.drizzleRead();
    if (d)
      return d.repository.getActiveSession(d.tenantId, cashierId, showroomId);
    // Packet40-B shadow dual-read (pos.reads; session open/close and
    // sale-create money closures never dual-execute). OFF = Prisma.
    const prismaRead = () =>
      this.prisma.posSession.findFirst({
        where: { cashierId, showroomId, status: 'open' },
        include: { showroom: true },
      });
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    return (
      shadowReadOrNull(
        this.shadow,
        'pos.reads',
        tenantId,
        prismaRead,
        repo && tenantId
          ? () => repo.getActiveSession(tenantId, cashierId, showroomId)
          : null,
      ) ?? prismaRead()
    );
  }

  async close(id: string, dto: CloseSessionDto, cashierId: string) {
    // Packet23-C 'pos.session-close' money closure (flag OFF).
    const money = selectPosSessionClose(this.flags, this.drizzleReads);
    if (money) {
      return money.repository.closeSession(
        money.tenantId,
        id,
        dto,
        cashierId,
      );
    }
    const session = await this.prisma.posSession.findFirst({
      where: { id, cashierId, status: 'open' },
      include: { orders: { where: { paymentStatus: 'PAID' } } },
    });
    if (!session) throw new NotFoundException('Active session not found');

    const totalSales = session.orders.reduce(
      (sum, o) => sum + Number(o.total),
      0,
    );
    const expectedBalance = Number(session.openingBalance) + totalSales;

    return this.prisma.posSession.update({
      where: { id },
      data: {
        status: 'closed',
        closingBalance: dto.closingBalance,
        expectedBalance,
        notes: dto.notes,
        closedAt: new Date(),
      },
    });
  }

  async getOrders(id: string) {
    return this.prisma.order.findMany({
      where: { posSessionId: id, trashedAt: null },
      include: { items: true, payments: true, customer: true },
      orderBy: { createdAt: 'desc' },
    });
  }
}
