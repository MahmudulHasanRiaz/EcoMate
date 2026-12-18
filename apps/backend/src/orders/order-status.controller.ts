import {
  Controller,
  Get,
  Put,
  Body,
  Param,
  NotFoundException,
  BadRequestException,
  Inject,
  Optional,
} from '@nestjs/common';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import {
  OrdersDrizzleRepository,
  selectOrdersWrites,
} from './orders-drizzle.repository';
import { PrismaService } from '../prisma/prisma.service';
import { RequiresFeature } from '@ecomate/feature-flags';
import { Permissions } from '../common/decorators/permissions.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { UpdateOrderStatusDto } from './dto/update-order-status.dto';

@Controller('order-statuses')
@RequiresFeature('admin_orders')
export class OrderStatusController {
  private readonly drizzleReads?: OrdersDrizzleRepository;

  constructor(
    private readonly prisma: PrismaService,
    // Packet19-E 'orders.writes' (flag OFF, @Optional appended).
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
  ) {
    this.drizzleReads = database
      ? new OrdersDrizzleRepository(database)
      : undefined;
  }

  @Roles('superadmin', 'admin', 'employee')
  @Get()
  findAll() {
    return this.prisma.orderStatus.findMany({ orderBy: { sortOrder: 'asc' } });
  }

  @Permissions('edit_orders')
  @Put(':id')
  async update(@Param('id') id: string, @Body() dto: UpdateOrderStatusDto) {
    const dw = selectOrdersWrites(this.flags, this.drizzleReads);
    if (dw) {
      const out = await dw.repository.updateOrderStatusConfig(
        dw.tenantId,
        id,
        dto,
      );
      if (out.kind === 'missing')
        throw new NotFoundException(`Order status ${id} not found`);
      if (out.kind === 'invalid-next')
        throw new BadRequestException(
          'One or more nextStatuses IDs are invalid',
        );
      return out.row;
    }
    const existing = await this.prisma.orderStatus.findFirst({
      where: { id },
    });
    if (!existing) throw new NotFoundException(`Order status ${id} not found`);

    if (dto.nextStatuses) {
      const valid = await this.prisma.orderStatus.count({
        where: { id: { in: dto.nextStatuses } },
      });
      if (valid !== dto.nextStatuses.length) {
        throw new BadRequestException(
          'One or more nextStatuses IDs are invalid',
        );
      }
    }

    return this.prisma.orderStatus.update({ where: { id }, data: dto as any });
  }
}
