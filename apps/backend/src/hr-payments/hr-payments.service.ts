import {
  Injectable,
  NotFoundException,
  BadRequestException,
  Optional,
  Inject,
} from '@nestjs/common';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import {
  PayrollDrizzleRepository,
  selectPayrollMoney,
  selectPayrollReads,
} from '../payroll/payroll-drizzle.repository';
import { PrismaService } from '../prisma/prisma.service';
import { CreatePaymentInput } from './dto/create-payment.dto';


import { PaymentJournalService } from '../accounting/payment-journal.service';

@Injectable()
export class HrPaymentsService {
  constructor(
    private prisma: PrismaService,
    // Phase 2 — auto-journal for recorded salary payments. Optional so the
    // existing unit tests that build the service without it keep working.
    @Optional() private readonly paymentJournal?: PaymentJournalService,
    // Drizzle read path (packet11-E, 'payroll.reads', flag-off).
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional() @Inject(CLOSURE_FLAGS) private flags?: ClosureFlagsService,
  ) {
    this.drizzleReads = database
      ? new PayrollDrizzleRepository(database)
      : undefined;
  }
  private readonly drizzleReads?: PayrollDrizzleRepository;
  private drizzleRead() {
    return selectPayrollReads(this.flags, this.drizzleReads);
  }
  // packet22-C 'payroll.payment' (flag OFF; registry/env coordinator's).
  private drizzleMoney() {
    return selectPayrollMoney(this.flags, this.drizzleReads, 'payroll.payment');
  }

  async createPayment(dto: CreatePaymentInput, actorId?: string) {
    const dm = this.drizzleMoney();
    {
      const result = await dm.repository.createPaymentMoney(
        dm.tenantId,
        dto,
        actorId,
      );
      // Journal leg stays post-commit + idempotent, as on Prisma path.
      await this.paymentJournal?.tryPostPayrollPayment(result.payment.id);
      return result;
    }
  }

  async findPayments(payslipId: string) {
    const d = this.drizzleRead();
    {
      const payments = await d.repository.findPayments(d.tenantId, payslipId);
      if (!payments)
        throw new NotFoundException(`Payslip with ID ${payslipId} not found`);
      return payments;
    }
  }

  // G-20 / Decision D3: replaces hard DELETE with an auditable void. Original
  // payment row immutable; voidedAt/voidedById/voidReason recorded. The payslip
  // status is recomputed from the live (non-voided) payment sum, so voiding a
  // full payment downgrades paid → partially_paid (or → approved at zero).
  async voidPayment(
    payslipId: string,
    paymentId: string,
    reason: string,
    actorId?: string,
  ) {
    if (!reason?.trim()) {
      throw new BadRequestException('reason is required to void a payment');
    }
    const dm = this.drizzleMoney();
    {
      const result = await dm.repository.voidPaymentMoney(
        dm.tenantId,
        payslipId,
        paymentId,
        reason.trim(),
        actorId,
      );
      await this.paymentJournal?.tryReversePayrollPayment(
        result.payment.id,
        `payroll payment voided: ${reason.trim()}`,
      );
      return result;
    }
  }
}
