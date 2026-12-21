import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  StreamableFile,
} from '@nestjs/common';
import { Roles } from '../common/decorators/roles.decorator';
import {
  Permissions,
  PermissionsAny,
} from '../common/decorators/permissions.decorator';
import { SkipSubscription } from '../tenancy/skip-subscription.decorator';
import { requireTenantId } from '../tenancy/tenant-context';
import { TenantBillingService } from './billing.service';
import { IsString, MaxLength, MinLength } from 'class-validator';
import { SubmitProofDto } from './dto/submit-proof.dto';

class ApplyCouponDto {
  @IsString()
  @MinLength(1)
  @MaxLength(30)
  code!: string;
}

/**
 * Tenant-facing billing. The whole controller skips the subscription guard
 * on purpose: a suspended or read-only tenant must still see its invoices
 * and pay them — billing is the way back to full access. The tenant id
 * always comes from the tenant context, never from the request.
 *
 * Access is permission-gated (Billing & Plan): reads need view_billing or
 * manage_billing, writes need manage_billing. Admin/superadmin hold both
 * by role default; an access preset is supreme, so a preset without them
 * closes billing even for an admin, and granting them to an employee
 * delegates exactly that much. Roles stay as the outer bound.
 */
@SkipSubscription()
@Controller('billing')
export class TenantBillingController {
  constructor(private readonly billing: TenantBillingService) {}

  @Get('methods')
  @Roles('superadmin', 'admin', 'employee')
  @PermissionsAny('view_billing', 'manage_billing')
  methods() {
    return this.billing.methods();
  }

  @Get('invoices')
  @Roles('superadmin', 'admin', 'employee')
  @PermissionsAny('view_billing', 'manage_billing')
  invoices() {
    return this.billing.invoices(requireTenantId());
  }

  @Get('invoices/:id')
  @Roles('superadmin', 'admin', 'employee')
  @PermissionsAny('view_billing', 'manage_billing')
  invoice(@Param('id', ParseUUIDPipe) id: string) {
    return this.billing.invoice(requireTenantId(), id);
  }

  @Post('invoices/:id/coupon')
  @Roles('superadmin', 'admin', 'employee')
  @Permissions('manage_billing')
  applyCoupon(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ApplyCouponDto,
  ) {
    return this.billing.applyCoupon(requireTenantId(), id, dto.code.trim());
  }

  @Post('invoices/:id/proofs')
  @Roles('superadmin', 'admin', 'employee')
  @Permissions('manage_billing')
  submitProof(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SubmitProofDto,
  ) {
    return this.billing.submitProof(requireTenantId(), id, dto);
  }

  @Get('invoices/:id/pdf')
  @Roles('superadmin', 'admin', 'employee')
  @PermissionsAny('view_billing', 'manage_billing')
  async invoicePdf(@Param('id', ParseUUIDPipe) id: string) {
    const { stream, filename } = await this.billing.invoicePdf(
      requireTenantId(),
      id,
    );
    return new StreamableFile(stream as any, {
      type: 'application/pdf',
      disposition: `attachment; filename="${filename}"`,
    });
  }
}
