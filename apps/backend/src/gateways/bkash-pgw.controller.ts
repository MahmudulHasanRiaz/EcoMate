import {
  Controller,
  Post,
  Get,
  Body,
  Query,
  Res,
  InternalServerErrorException,
  NotFoundException,
  BadRequestException,
  Logger,
  Optional,
  Inject,
} from '@nestjs/common';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import {
  PgwClaimDrizzleRepository,
  gatewaysDrizzlePgwClaim,
} from './pgw-claim-drizzle.repository';

import { PaymentStatus } from '@prisma/client';
import { BkashPgwService } from './bkash-pgw.service';
import { PrismaService } from '../prisma/prisma.service';
import { PaymentJournalService } from '../accounting/payment-journal.service';
import { assertGatewayUsableOnSurface } from '../payments/payment-account';
import { Public } from '../common/decorators/public.decorator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { RateLimitPolicy } from '../common/rate-limit/rate-limit-policy.decorator';
import { RequiresFeature } from '@ecomate/feature-flags';
import type { FastifyReply } from 'fastify';

/**
 * ATOMIC IDEMPOTENCY: Schema now has
 *   @@unique([transactionId, gatewayCode]) and providerPaymentId @unique
 * on Payment. This ensures that for a given gateway+transactionId or a
 * given bKash paymentID, at most one row can exist.  Conditional update
 * (WHERE status=PENDING) plus the uniqueness invariant guarantees
 * cross-process atomic idempotency.
 *
 * Pre-deploy: audit that no existing Payment rows have duplicate
 * (transactionId, gatewayCode) or providerPaymentId.  If duplicates exist,
 * the unique index creation fails and must be resolved first.
 */
@Controller('payments/bkash')
export class BkashPgwController {
  private readonly drizzleClaim?: PgwClaimDrizzleRepository;

  constructor(
    private readonly bkash: BkashPgwService,
    private readonly prisma: PrismaService,
    // Phase 2 — auto-journal for the receipt this gateway confirms. Optional so
    // existing unit tests that build the controller without it keep working.
    @Optional() private readonly paymentJournal?: PaymentJournalService,
    // Packet38-C 'gateways.pgw-claim' dual-path (flag OFF,
    // fail-to-Prisma; registry/env coordinator-owned).
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
  ) {
    this.drizzleClaim = database
      ? new PgwClaimDrizzleRepository(database)
      : undefined;
  }

  private drizzle() {
    return gatewaysDrizzlePgwClaim(this.flags, this.drizzleClaim);
  }


  /**
   * Initiate a bKash payment session.
   *
   * Tx 1 — lock order, recheck, create PENDING Payment, COMMIT.
   * Outside tx — call bKash createPayment API.
   * Tx 2 (short) — bind providerPaymentId to the Payment row.
   * On provider failure — mark Payment FAILED so it doesn't consume
   * the outstanding balance permanently.
   */
  @Public()
  @RequiresFeature('gateway_bkash')
  @RateLimitPolicy('checkout')
  @Post('create')
  async create(
    @Body()
    dto: { orderId: string; token?: string },
    @CurrentUser() user?: { userId: string },
  ) {
    // D6: the PGW is a website-surface gateway — refuse initiation when it
    // is disabled or hidden from the storefront.
    await assertGatewayUsableOnSurface(this.prisma, 'bkash_pgw', 'storefront');
    const selected = this.drizzle();
    if (selected) {
      const reserved = await selected.repository.reservePayment(
        selected.tenantId,
        { orderId: dto.orderId, gatewayCode: 'bkash_pgw' },
        (order) => {
          const ownsOrder = user?.userId && order.customerId === user.userId;
          const hasValidToken = dto.token && order.viewToken === dto.token;
          if (!ownsOrder && !hasValidToken) {
            throw new NotFoundException('Order not found');
          }
          const totalPaidOrPending = order.payments
            .filter((p) => p.status === PaymentStatus.PAID || p.status === PaymentStatus.PENDING)
            .reduce((sum, p) => sum + Number(p.amount), 0);
          const outstanding = Number(order.total) - totalPaidOrPending;
          if (outstanding <= 0) {
            throw new BadRequestException('Order is already fully paid');
          }
          return { amount: outstanding };
        },
      );
      if (!reserved) throw new NotFoundException('Order not found');
      return this.createWithReservation(reserved.payment, selected);
    }
    // Tx 1: lock, recheck, reserve PENDING Payment
    const paymentRecord = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRawUnsafe(
        'SELECT id FROM "Order" WHERE id = $1 FOR UPDATE',
        dto.orderId,
      );

      const order = await tx.order.findFirst({
        where: { id: dto.orderId },
        select: {
          id: true, total: true, displayId: true, viewToken: true, customerId: true,
          payments: { select: { amount: true, status: true } },
        },
      });

      if (!order) throw new NotFoundException('Order not found');

      const ownsOrder = user?.userId && order.customerId === user.userId;
      const hasValidToken = dto.token && order.viewToken === dto.token;
      if (!ownsOrder && !hasValidToken) {
        throw new NotFoundException('Order not found');
      }

      const totalPaidOrPending = order.payments
        .filter((p) => p.status === PaymentStatus.PAID || p.status === PaymentStatus.PENDING)
        .reduce((sum, p) => sum + Number(p.amount), 0);
      const outstanding = Number(order.total) - totalPaidOrPending;

      if (outstanding <= 0) {
        throw new BadRequestException('Order is already fully paid');
      }

      return tx.payment.create({
        data: {
          orderId: order.id,
          gatewayCode: 'bkash_pgw',
          amount: outstanding,
          status: PaymentStatus.PENDING,
        },
      });
    });
    // Tx 1 committed — order unlocked.
    return this.createWithReservation(paymentRecord, null);
  }

  private async createWithReservation(
    paymentRecord: { id: string; amount: unknown },
    selected: ReturnType<BkashPgwController['drizzle']>,
  ) {
    // Provider call outside DB transaction
    let bkashResult;
    try {
      bkashResult = await this.bkash.createPayment(
        Number(paymentRecord.amount),
        paymentRecord.id,
        paymentRecord.id, // use Payment.id as invoice reference
      );
    } catch (err) {
      // Provider create failed — mark reservation FAILED (no active provider session)
      const markFailed = selected
        ? selected.repository.markFailed(selected.tenantId, paymentRecord.id)
        : this.prisma.payment.update({
            where: { id: paymentRecord.id },
            data: { status: PaymentStatus.FAILED },
          });
      await markFailed.catch((e) => Logger.error(`bKash: failed to mark payment failed: ${e}`, 'BkashPgwController'));
      throw err;
    }

    // Short Tx 2: bind providerPaymentId
    // If this fails AFTER provider success, do NOT mark FAILED — provider has a live session
    // and a callback may arrive at any time to recover via the unique providerPaymentId.
    try {
      if (selected) {
        await selected.repository.bindProviderPaymentId(
          selected.tenantId,
          paymentRecord.id,
          bkashResult.paymentID,
        );
      } else {
        await this.prisma.payment.update({
          where: { id: paymentRecord.id },
          data: { providerPaymentId: bkashResult.paymentID },
        });
      }
    } catch (err) {
      Logger.error(
        `bKash: providerPaymentId binding failed for payment ${paymentRecord.id}: ${err}`,
        'BkashPgwController',
      );
      // Return a soft error — caller sees "payment initiation failed".
      // The row stays PENDING without providerPaymentId.
      // On callback, if provider returns the Payment.id as payerReference,
      // the callback recovery path can bind it atomically.
      throw new InternalServerErrorException('Payment binding failed');
    }

    return { paymentID: bkashResult.paymentID, bkashURL: bkashResult.bkashURL };
  }

  /**
   * bKash post-payment callback.
   *
   * Resolves the initiated Payment by providerPaymentId, verifies the
   * provider response, and conditionally updates PENDING→PAID if and
   * only if the row is still PENDING.  Idempotent: if already PAID the
   * conditional update is a no-op (count=0) and we redirect safely.
   *
   * Failure/cancel/provider-error redirects are generic — no unverified
   * order id or token is ever exposed in the Location header.
   */
  @Public()
  @RateLimitPolicy('checkout')
  @Get('callback')
  async callback(@Query() query: any, @Res() res: FastifyReply) {
    const { paymentID, status } = query;
    const storefrontUrl =
      process.env['STOREFRONT_URL'] || 'http://localhost:3000';

    if (status !== 'success' || !paymentID) {
      // Payment failed/cancelled — generic redirect, no token/no orderId.
      res.redirect(`${storefrontUrl}/checkout/thank-you?pending=true`);
      return;
    }

    try {
      const { token } = await this.bkash.grantToken();
      const result = await this.bkash.executePayment(paymentID, token);

      if (result.transactionStatus !== 'Completed') {
        res.redirect(`${storefrontUrl}/checkout/thank-you?pending=true`);
        return;
      }

      // Require provider payerReference to exactly match our bound Payment.id
      if (!result.payerReference) {
        Logger.error(
          `bKash callback: missing payerReference for paymentID ${paymentID}`,
          'BkashPgwController',
        );
        res.redirect(`${storefrontUrl}/checkout/thank-you?pending=true`);
        return;
      }

      // Atomic conditional update inside a transaction
      let redirectViewToken: string | null = null;
      let orderIdForRedirect: string | null = null;
      let isDuplicate = false;
      // Phase 2: the row that this callback just flipped PENDING→PAID.
      let paidPaymentId: string | null = null;

      const selected = this.drizzle();
      if (selected) {
        const settled = await selected.repository.settleClaim(
          selected.tenantId,
          { providerPaymentId: paymentID, finalGatewayCode: 'bkash' },
          (pending) => {
            if (result.payerReference !== pending.id) {
              Logger.error(
                `bKash callback: payerReference mismatch — provider=${result.payerReference} expected=${pending.id}`,
                'BkashPgwController',
              );
              return null;
            }
            if (result.currency !== 'BDT') {
              Logger.error(
                `bKash callback: invalid currency ${result.currency} for payment ${paymentID}`,
                'BkashPgwController',
              );
              return null;
            }
            if (Number(result.amount) !== Number(pending.amount)) {
              Logger.error(
                `bKash callback: amount mismatch — provider=${result.amount} expected=${pending.amount}`,
                'BkashPgwController',
              );
              return null;
            }
            return { transactionId: result.trxID };
          },
        );
        if (settled.outcome === 'paid') {
          paidPaymentId = settled.paidPaymentId;
          orderIdForRedirect = settled.orderId;
          redirectViewToken = settled.viewToken;
        } else if (settled.outcome === 'duplicate') {
          isDuplicate = true;
          orderIdForRedirect = settled.orderId;
        }
      } else await this.prisma.$transaction(async (tx) => {
        const pendingPayment = await tx.payment.findFirst({
          where: {
            providerPaymentId: paymentID,
            status: PaymentStatus.PENDING,
          },
          select: { id: true, orderId: true, amount: true },
        });

        if (!pendingPayment) {
          // Could be a duplicate of an already-PAID payment, or unknown.
          const paidCheck = await tx.payment.findFirst({
            where: { providerPaymentId: paymentID, status: PaymentStatus.PAID },
            select: { orderId: true },
          });
          if (paidCheck) {
            // True duplicate — same bound payment already PAID
            isDuplicate = true;
            orderIdForRedirect = paidCheck.orderId;
          }
          // Otherwise unknown/mismatched — leave redirectPending (generic failure)
          return;
        }

        // Verify payerReference matches the bound Payment.id
        if (result.payerReference !== pendingPayment.id) {
          Logger.error(
            `bKash callback: payerReference mismatch — provider=${result.payerReference} expected=${pendingPayment.id}`,
            'BkashPgwController',
          );
          return;
        }

        if (result.currency !== 'BDT') {
          Logger.error(
            `bKash callback: invalid currency ${result.currency} for payment ${paymentID}`,
            'BkashPgwController',
          );
          return;
        }

        if (Number(result.amount) !== Number(pendingPayment.amount)) {
          Logger.error(
            `bKash callback: amount mismatch — provider=${result.amount} expected=${pendingPayment.amount}`,
            'BkashPgwController',
          );
          return;
        }

        // Conditional update: PENDING → PAID
        const updateResult = await tx.payment.updateMany({
          where: { id: pendingPayment.id, status: PaymentStatus.PENDING },
          data: {
            status: PaymentStatus.PAID,
            transactionId: result.trxID,
            gatewayCode: 'bkash',
            verifiedAt: new Date(),
            // B: gateway callback — verified by the provider flow, not a human.
            verificationSource: 'auto',
          },
        });

        if (updateResult.count === 0) {
          // Concurrent processor already handled this
          isDuplicate = true;
          orderIdForRedirect = pendingPayment.orderId;
          return;
        }

        paidPaymentId = pendingPayment.id;

        // Update order paymentStatus from aggregate
        const paidAgg = await tx.payment.aggregate({
          where: { orderId: pendingPayment.orderId, status: PaymentStatus.PAID },
          _sum: { amount: true },
        });
        const totalPaid = Number(paidAgg._sum.amount || 0);
        const orderData = await tx.order.findFirst({
          where: { id: pendingPayment.orderId },
          select: { total: true, viewToken: true },
        });

        if (orderData) {
          redirectViewToken = orderData.viewToken;
          orderIdForRedirect = pendingPayment.orderId;

          const newPaymentStatus =
            totalPaid >= Number(orderData.total)
              ? PaymentStatus.PAID
              : PaymentStatus.PARTIAL_PAID;

          await tx.order.update({
            where: { id: pendingPayment.orderId },
            data: { paymentStatus: newPaymentStatus },
            select: { id: true },
          });
        }
      });

      // Phase 2: the receipt is now RECORDED — post its journal (idempotent,
      // never throws; a COD-classified order posts nothing).
      if (paidPaymentId) {
        await this.paymentJournal?.tryPostOrderPayment(paidPaymentId);
      }

      if (orderIdForRedirect && redirectViewToken) {
        res.redirect(
          `${storefrontUrl}/checkout/thank-you?orderId=${orderIdForRedirect}&t=${redirectViewToken}`,
        );
      } else if (isDuplicate) {
        // True duplicate — safe success (already PAID)
        res.redirect(`${storefrontUrl}/checkout/thank-you`);
      } else {
        // Unknown/mismatch or zero conditional update — generic pending
        res.redirect(`${storefrontUrl}/checkout/thank-you?pending=true`);
      }
    } catch (err) {
      Logger.error(`bKash callback error: ${err}`, 'BkashPgwController');
      res.redirect(`${storefrontUrl}/checkout/thank-you?pending=true`);
    }
  }
}
