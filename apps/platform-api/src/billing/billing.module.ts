import { forwardRef, Module } from '@nestjs/common';
import {
  ClosureFlagsModule,
  PlatformDatabaseModule,
} from '../database';
import { EmailBalanceModule } from '../email-balance/email-balance.module';
import { SmsBalanceModule } from '../sms-balance/sms-balance.module';
import { BillingController } from './billing.controller';
import { BillingEnforcementController } from './billing-enforcement.controller';
import { BillingModeService } from './billing-mode.service';
import { BillingService } from './billing.service';
import { DepositService } from './deposits.service';
import { InvoicePdfService } from './invoice-pdf.service';
import { InvoiceService } from './invoice.service';
import { OffersService } from './offers.service';
import { RefundService } from './refunds.service';

@Module({
  // Circular by design (see BillingService ctor): approveProof credits
  // email top-ups in-transaction, while EmailBalanceService creates
  // top-up invoices through InvoiceService. forwardRef on both sides.
  imports: [
    forwardRef(() => EmailBalanceModule),
    forwardRef(() => SmsBalanceModule),
    // billing.reads dual-path (flag OFF = Prisma; construction never
    // connects — the pool is lazy and closure flags fail to Prisma).
    PlatformDatabaseModule,
    ClosureFlagsModule,
  ],
  controllers: [BillingController, BillingEnforcementController],
  providers: [
    BillingService,
    InvoiceService,
    InvoicePdfService,
    BillingModeService,
    OffersService,
    RefundService,
    DepositService,
  ],
  exports: [
    BillingService,
    InvoiceService,
    InvoicePdfService,
    BillingModeService,
    OffersService,
    RefundService,
    DepositService,
  ],
})
export class BillingModule {}
