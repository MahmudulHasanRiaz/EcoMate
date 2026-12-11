import { Controller, Get, Put, Param, Query, Body } from '@nestjs/common';
import { ShipmentService } from './shipment.service';
import { Roles } from '../common/decorators/roles.decorator';
import { CreateOrUpdateShipmentDto } from './dto/shipment.dto';

@Controller('shipments')
export class ShipmentController {
  constructor(private readonly svc: ShipmentService) {}

  @Roles('superadmin', 'admin', 'employee')
  @Get()
  findAll(
    @Query('page') page?: string,
    @Query('perPage') perPage?: string,
    @Query('search') search?: string,
    @Query('courier') courier?: string,
    @Query('status') status?: string,
  ) {
    return this.svc.findAll({
      page: page ? parseInt(page) : undefined,
      perPage: perPage ? parseInt(perPage) : undefined,
      search,
      courier,
      status,
    });
  }

  @Roles('superadmin', 'admin', 'employee')
  @Get('order/:orderId')
  findByOrderId(@Param('orderId') orderId: string) {
    return this.svc.findByOrderId(orderId);
  }

  @Roles('superadmin', 'admin', 'employee')
  @Put('order/:orderId')
  createOrUpdate(
    @Param('orderId') orderId: string,
    @Body() dto: CreateOrUpdateShipmentDto,
  ) {
    return this.svc.createOrUpdate(orderId, dto);
  }
}
