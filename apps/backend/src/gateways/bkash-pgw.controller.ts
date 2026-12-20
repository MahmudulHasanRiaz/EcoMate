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

import { PaymentStatus } from '../database/shared-types';
import { BkashPgwService } from './bkash-pgw.service';
import { PrismaService } from '../prisma/prisma.service';
import { PaymentJournalService } from '../accounting/payment-journal.service';
import { assertGatewayUsableOnSurface } from '../payments/payment-account';
import { Public } from '../common/decorators/public.decorator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import {
  RateLimitPolicy,
} from '../common/rate-limit/rate-limit-policy.decorator';
import { RequiresFeature } from '@ecomate/feature-flags';
import type { FastifyReply } from 'fastify';
import {
  laneDPinned,
  type LaneDPinnedClient,
} from '../common/lane-d-pinned-drizzle.repository';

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

  private readonly db: LaneDPinnedClient;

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

    this.db = laneDPinned(database, prisma);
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
    await assertGatewayUsableOnSurface(this.db, 'bkash_pgw', 'storefront');
    const selected = this.drizzle();
    {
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
        : this.db.payment.update({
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
        await this.db.payment.update({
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
      {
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
      }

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
