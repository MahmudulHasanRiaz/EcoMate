import { Body, Controller, Get, Put, Query } from '@nestjs/common';
import { RequiresFeature } from '@ecomate/feature-flags';
import { Roles } from '../common/decorators/roles.decorator';
import { OrderSmsService, ORDER_SMS_FEATURE } from './order-sms.service';
import {
  UpdateOrderSmsSettingDto,
  UpdateOrderSmsStatusSettingsDto,
} from './dto/order-sms.dto';

/**
 * Tenant order-SMS settings + send log. Same entitlement gate as the
 * notifications surface (see ORDER_SMS_FEATURE). There is deliberately
 * no "send SMS" endpoint here: order SMS is transactional and fires
 * only from genuine order transitions — a free-form send endpoint would
 * be a promotional/broadcast path in disguise (BTRC).
 */
@Controller('order-sms')
@RequiresFeature(ORDER_SMS_FEATURE)
export class OrderSmsController {
  constructor(private readonly svc: OrderSmsService) {}

  @Roles('superadmin', 'admin', 'employee')
  @Get('settings')
  getSettings() {
    return this.svc.getSettings();
  }

  @Roles('superadmin', 'admin')
  @Put('settings')
  updateSetting(@Body() dto: UpdateOrderSmsSettingDto) {
    return this.svc.updateSetting(dto.eventType, {
      enabled: dto.enabled,
      template: dto.template,
      statuses: dto.statuses,
    });
  }

  /** Per-status on/off + message for every order status. */
  @Roles('superadmin', 'admin', 'employee')
  @Get('settings/statuses')
  getStatusSettings() {
    return this.svc.getStatusSettings();
  }

  @Roles('superadmin', 'admin')
  @Put('settings/statuses')
  updateStatusSettings(@Body() dto: UpdateOrderSmsStatusSettingsDto) {
    return this.svc.updateStatusSettings(dto.settings);
  }

  @Roles('superadmin', 'admin', 'employee')
  @Get('balance')
  getBalance() {
    return this.svc.getBalance();
  }

  @Roles('superadmin', 'admin', 'employee')
  @Get('logs')
  listLogs(
    @Query('page') page?: string,
    @Query('perPage') perPage?: string,
    @Query('status') status?: string,
    @Query('orderId') orderId?: string,
    @Query('eventType') eventType?: string,
    @Query('search') search?: string,
  ) {
    const pageNum = page ? parseInt(page, 10) : 1;
    const perPageNum = perPage ? parseInt(perPage, 10) : 20;
    return this.svc.listLogs(
      Number.isNaN(pageNum) ? 1 : pageNum,
      Number.isNaN(perPageNum) ? 20 : perPageNum,
      status,
      orderId,
      eventType,
      search,
    );
  }
}
