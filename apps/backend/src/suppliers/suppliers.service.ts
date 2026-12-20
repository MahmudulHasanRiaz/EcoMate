import {
  Inject,
  Injectable,
  NotFoundException,
  ConflictException,
  BadRequestException,
  Optional,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import {
  CLOSURE_FLAGS,
  type ClosureFlagsService,
  type ClosureKey,
} from '../database/flags';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';
import {
  SHADOW_COMPARE,
  shadowReadOrNull,
  type ShadowCompareService,
} from '../database/shadow';
import { SuppliersDrizzleRepository } from './suppliers-drizzle.repository';
import { CreateSupplierDto } from './dto/create-supplier.dto';
import { UpdateSupplierDto } from './dto/update-supplier.dto';
import { CreatePaymentDto } from './dto/create-payment.dto';
import {
  requireConfiguredGateway,
  resolvePaymentAccountId,
} from '../payments/payment-account';
import { PaymentJournalService } from '../accounting/payment-journal.service';

@Injectable()
export class SuppliersService {
  private readonly drizzleReads?: SuppliersDrizzleRepository;

  /**
   * DatabaseService and ClosureFlagsService are optional so existing
   * tests and any boot without those modules keep working on the
   * Prisma path (fail-to-Prisma). SuppliersModule imports both;
   * construction never connects (lazy pool), so flag-off boot is
   * unchanged.
   */
  constructor(
    private prisma: PrismaService,
    // Phase 2 — auto-journal for recorded supplier payments. Optional so the
    // existing unit tests that build the service without it keep working.
    @Optional() private readonly paymentJournal?: PaymentJournalService,
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
    @Optional()
    @Inject(SHADOW_COMPARE)
    private shadow?: ShadowCompareService,
  ) {
    this.drizzleReads = database
      ? new SuppliersDrizzleRepository(database)
      : undefined;
  }

  /**
   * Dual-path read selection (packet3, brands pattern): the
   * closure-flag system is the only enable path — 'suppliers.reads'
   * via DRIZZLE_CLOSURES / DRIZZLE_CLOSURE_SUPPLIERS_READS
   * (+ optional tenant cohort), gated by the DRIZZLE_DATABASE_ENABLED
   * master switch. Anything else — flags unwired, default off, master
   * off, cohort mismatch — is the Prisma path. Rollback is flipping
   * the closure flag off.
   *
   * The cohort check uses the tenant from request context when one
   * is present (cohort configured + no tenant = off, per closure-flag
   * semantics); requireTenantId() runs only once Drizzle is selected,
   * for the query itself, so the Prisma path never gains a tenant-
   * context requirement it did not have. Enabled but no
   * DatabaseService wired is a misconfiguration and throws — silently
   * serving Prisma would mask it, and a Drizzle error likewise
   * surfaces instead of falling back. Writes have their own closure
   * ('suppliers.writes', drizzleWrite below) for create/update/
   * remove ONLY; createPayment is money and stays pinned on Prisma
   * regardless of either flag.
   */
  private drizzleRead(): {
    repository: SuppliersDrizzleRepository;
    tenantId: string;
  } | null {
    const tenantId = getTenantContext()?.tenantId;
    if (!this.flags?.isClosureEnabled('suppliers.reads', tenantId)) {
      return null;
    }
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "suppliers.reads" is enabled but DatabaseService ' +
          'is not wired into SuppliersModule; refusing to silently ' +
          'fall back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  /**
   * Dual-path write selection (packet17-D, designations pattern):
   * 'suppliers.writes' via DRIZZLE_CLOSURES /
   * DRIZZLE_CLOSURE_SUPPLIERS_WRITES (+ optional _TENANTS cohort),
   * gated by DRIZZLE_DATABASE_ENABLED. Default off = Prisma;
   * rollback is flipping the flag off. Registry entry + env
   * companions land in the packet17 integration packet (not touched
   * here; the ClosureKey cast goes away then) — until registered,
   * production warns + fails to Prisma and dev/test throw on the
   * unknown key. Flags-unwired short-circuits first.
   * createPayment NEVER consults this (money, pinned Prisma).
   */
  private drizzleWrite(): {
    repository: SuppliersDrizzleRepository;
    tenantId: string;
  } | null {
    if (!this.flags) return null;
    const tenantId = getTenantContext()?.tenantId;
    if (
      !this.flags.isClosureEnabled('suppliers.writes' as ClosureKey, tenantId)
    ) {
      return null;
    }
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "suppliers.writes" is enabled but DatabaseService ' +
          'is not wired into SuppliersModule; refusing to silently ' +
          'fall back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  async create(createSupplierDto: CreateSupplierDto) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      return drizzle.repository.create(drizzle.tenantId, createSupplierDto);
    }
    const existing = await this.prisma.supplier.findFirst({
      where: { slug: createSupplierDto.slug },
    });

    if (existing) {
      throw new ConflictException('Supplier with this slug already exists');
    }

    return this.prisma.supplier.create({
      data: createSupplierDto,
    });
  }

  async findAll(activeOnly = false, page = 1, perPage = 20) {
    perPage = Math.min(100, Math.max(1, Math.floor(perPage) || 20));
    const drizzle = this.drizzleRead();
    if (drizzle) {
      return drizzle.repository.findAll(
        drizzle.tenantId,
        activeOnly,
        page,
        perPage,
      );
    }
    // Packet43-G shadow dual-read (suppliers.reads), OFF default.
    // Supplier payments (money) are never shadowed/dual-executed.
    const prismaRead = async () => {
      const skip = (page - 1) * perPage;
      const where = activeOnly ? { isActive: true } : {};
      const [data, total] = await Promise.all([
        this.prisma.supplier.findMany({
          where,
          orderBy: { createdAt: 'desc' },
          skip,
          take: perPage,
          include: { _count: { select: { purchases: true } } },
        }),
        this.prisma.supplier.count({ where }),
      ]);
      return {
        data,
        meta: {
          total,
          page,
          perPage,
          totalPages: Math.ceil(total / perPage),
        },
      };
    };
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    return (
      shadowReadOrNull(
        this.shadow,
        'suppliers.reads',
        tenantId,
        prismaRead,
        repo && tenantId
          ? () => repo.findAll(tenantId, activeOnly, page, perPage)
          : null,
      ) ?? prismaRead()
    );
  }

  async findOne(id: string) {
    const drizzle = this.drizzleRead();
    const prismaRead = () =>
      this.prisma.supplier.findFirst({
        where: { id },
        include: {
          _count: {
            select: { purchases: true },
          },
          payments: {
            take: 10,
            orderBy: { createdAt: 'desc' },
            include: {
              invoices: true,
            },
          },
        },
      });
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    const supplier = drizzle
      ? await drizzle.repository.findOne(drizzle.tenantId, id)
      : await (shadowReadOrNull(
          this.shadow,
          'suppliers.reads',
          tenantId,
          prismaRead,
          repo && tenantId ? () => repo.findOne(tenantId, id) : null,
        ) ?? prismaRead());

    if (!supplier) {
      throw new NotFoundException(`Supplier with ID ${id} not found`);
    }

    return supplier;
  }

  async createPayment(supplierId: string, dto: CreatePaymentDto) {
    const supplier = await this.prisma.supplier.findFirst({
      where: { id: supplierId },
    });

    if (!supplier) {
      throw new NotFoundException(`Supplier with ID ${supplierId} not found`);
    }

    // A negative/zero/>2dp payment would decrement totalPaid and
    // INCREMENT the payable balance — fabricated money. Reject up front
    // (internal callers bypass the DTO).
    if (
      !Number.isFinite(dto.amount) ||
      dto.amount <= 0 ||
      Math.abs(dto.amount * 100 - Math.round(dto.amount * 100)) >= 1e-9
    ) {
      throw new BadRequestException(
        'Supplier payment amount must be a positive amount with at most 2 decimal places',
      );
    }
    if (new Prisma.Decimal(dto.amount).gt(supplier.balance)) {
      throw new ConflictException(
        `Payment amount (${dto.amount}) exceeds outstanding balance (${supplier.balance})`,
      );
    }

    // Part 5: money-out destination is configured, never typed. A supplied
    // gateway must exist; the mapped account is stamped unless an eligible
    // account is supplied explicitly.
    const gateway = dto.paymentMethod
      ? await requireConfiguredGateway(this.prisma, dto.paymentMethod)
      : null;
    const accountId = await resolvePaymentAccountId(this.prisma, {
      accountId: dto.accountId,
      gatewayAccountId: gateway?.accountId,
    });

    const now = new Date();
    const dateStr = `${now.getFullYear().toString().slice(-2)}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`;
    const todayPrefix = `PINV-${dateStr}-`;

    return this.prisma
      .$transaction(async (tx) => {
        const lastTodayInvoice = await tx.supplierPaymentInvoice.findFirst({
          where: { invoiceNo: { startsWith: todayPrefix } },
          orderBy: { invoiceNo: 'desc' },
        });

        let nextSeq = 1;
        if (lastTodayInvoice) {
          const parts = lastTodayInvoice.invoiceNo.split('-');
          nextSeq = parseInt(parts[2], 10) + 1;
        }

        const invoiceNo = `${todayPrefix}${String(nextSeq).padStart(4, '0')}`;

        const payment = await tx.supplierPayment.create({
          data: {
            supplierId,
            amount: dto.amount,
            paidAt: dto.paidAt ? new Date(dto.paidAt) : new Date(),
            paymentMethod: dto.paymentMethod,
            accountId,
            reference: dto.reference,
            notes: dto.notes,
            invoices: {
              create: { invoiceNo },
            },
          },
          include: { invoices: true },
        });

        await tx.supplier.update({
          where: { id: supplierId },
          data: {
            totalPaid: { increment: dto.amount },
            balance: { decrement: dto.amount },
          },
        });

        return payment;
      })
      .then(async (payment) => {
        // Phase 2: paying a supplier settles a payable — Dr the supplier payable
        // leaf / Cr the mapped asset leaf the money left from. Posted AFTER the
        // payment commits; idempotent, never fatal to the payment.
        await this.paymentJournal?.tryPostSupplierPayment(payment.id);
        return payment;
      });
  }

  async getPayments(supplierId: string, page: number, perPage: number) {
    perPage = Math.min(100, Math.max(1, Math.floor(perPage) || 20));
    const drizzle = this.drizzleRead();
    if (drizzle) {
      const result = await drizzle.repository.getPayments(
        drizzle.tenantId,
        supplierId,
        page,
        perPage,
      );
      if (!result) {
        throw new NotFoundException(`Supplier with ID ${supplierId} not found`);
      }
      return result;
    }
    const supplier = await this.prisma.supplier.findFirst({
      where: { id: supplierId },
    });

    if (!supplier) {
      throw new NotFoundException(`Supplier with ID ${supplierId} not found`);
    }

    const skip = (page - 1) * perPage;

    const [data, total] = await Promise.all([
      this.prisma.supplierPayment.findMany({
        where: { supplierId },
        orderBy: { createdAt: 'desc' },
        skip,
        take: perPage,
        include: { invoices: true },
      }),
      this.prisma.supplierPayment.count({
        where: { supplierId },
      }),
    ]);

    return {
      data,
      meta: {
        total,
        page,
        perPage,
        totalPages: Math.ceil(total / perPage),
      },
    };
  }

  async getPayment(paymentId: string) {
    const drizzle = this.drizzleRead();
    const payment = drizzle
      ? await drizzle.repository.getPayment(drizzle.tenantId, paymentId)
      : await this.prisma.supplierPayment.findFirst({
          where: { id: paymentId },
          include: {
            invoices: true,
            supplier: {
              select: {
                id: true,
                name: true,
                slug: true,
              },
            },
          },
        });

    if (!payment) {
      throw new NotFoundException(`Payment with ID ${paymentId} not found`);
    }

    return payment;
  }

  async update(id: string, updateSupplierDto: UpdateSupplierDto) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      try {
        return await drizzle.repository.update(
          drizzle.tenantId,
          id,
          updateSupplierDto,
        );
      } catch (err) {
        if ((err as { code?: string } | null)?.code === 'P2025') {
          throw new NotFoundException(`Supplier with ID ${id} not found`);
        }
        throw err;
      }
    }
    await this.findOne(id);

    if (updateSupplierDto.slug) {
      const existing = await this.prisma.supplier.findFirst({
        where: { slug: updateSupplierDto.slug },
      });
      if (existing && existing.id !== id) {
        throw new ConflictException('Supplier with this slug already exists');
      }
    }

    return this.prisma.supplier.update({
      where: { id },
      data: updateSupplierDto,
    });
  }

  async remove(id: string) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      try {
        return await drizzle.repository.remove(drizzle.tenantId, id);
      } catch (err) {
        if ((err as { code?: string } | null)?.code === 'P2025') {
          throw new NotFoundException(`Supplier with ID ${id} not found`);
        }
        throw err;
      }
    }
    const supplier = await this.findOne(id);

    if (supplier._count.purchases > 0) {
      throw new ConflictException(
        `Cannot delete supplier with ${supplier._count.purchases} associated purchase(s). Remove purchase associations first.`,
      );
    }

    return this.prisma.supplier.delete({
      where: { id },
    });
  }
}
