import { Injectable, Optional, Inject } from '@nestjs/common';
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

import { SHADOW_COMPARE, type ShadowCompareService } from '../database/shadow';
import { OpenSessionDto } from './dto/open-session.dto';
import { CloseSessionDto } from './dto/close-session.dto';
import {
  laneDPinned,
  type LaneDPinnedClient,
} from '../common/lane-d-pinned-drizzle.repository';

@Injectable()
export class SessionsService {
  private readonly drizzleReads?: PosDrizzleRepository;
  private readonly db: LaneDPinnedClient;
  constructor(
    private readonly prisma: PrismaService,
    // Drizzle read path (packet11-E, 'pos.reads', flag-off).
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional() @Inject(CLOSURE_FLAGS) private flags?: ClosureFlagsService,
    @Optional() @Inject(SHADOW_COMPARE)
    private shadow?: ShadowCompareService,
  ) {
    this.db = laneDPinned(database, prisma);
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
    {
      return money.repository.openSession(money.tenantId, dto, cashierId);
    }
  }

  async getActive(cashierId: string, showroomId: string) {
    const d = this.drizzleRead();
    return d.repository.getActiveSession(d.tenantId, cashierId, showroomId);
  }

  async close(id: string, dto: CloseSessionDto, cashierId: string) {
    // Packet23-C 'pos.session-close' money closure (flag OFF).
    const money = selectPosSessionClose(this.flags, this.drizzleReads);
    {
      return money.repository.closeSession(
        money.tenantId,
        id,
        dto,
        cashierId,
      );
    }
  }

  async getOrders(id: string) {
    return this.db.order.findMany({
      where: { posSessionId: id, trashedAt: null },
      include: { items: true, payments: true, customer: true },
      orderBy: { createdAt: 'desc' },
    });
  }
}
