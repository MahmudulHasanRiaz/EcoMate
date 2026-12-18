import {
  Controller, Post, Get, Body, Query, Res, Logger, Optional, Inject,
  InternalServerErrorException, NotFoundException, BadRequestException,
} from '@nestjs/common';
import { PaymentStatus } from '@prisma/client';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import {
  PgwClaimDrizzleRepository,
  gatewaysDrizzlePgwClaim,
} from './pgw-claim-drizzle.repository';

import { PipraPayService } from './piprapay.service';
import { PrismaService } from '../prisma/prisma.service';
import { PaymentJournalService } from '../accounting/payment-journal.service';
import { assertGatewayUsableOnSurface } from '../payments/payment-account';
import { Public } from '../common/decorators/public.decorator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { RateLimitPolicy } from '../common/rate-limit/rate-limit-policy.decorator';
import { RequiresFeature } from '@ecomate/feature-flags';
import type { FastifyReply } from 'fastify';

/**
 * PipraPay checkout, mirroring the bKash PGW atomic pattern: reserve a
 * PENDING Payment under the order lock, call the provider outside the
 * transaction, bind providerPaymentId=pp_id, and only flip
 * PENDING->PAID after a server-side verify-payment confirms status,
 * amount, currency and our metadata paymentId. The webhook is unsigned
 * and the return URL is browser-controlled — neither is trusted; both
 * only trigger the same verify path. Idempotent via the conditional
 * update + providerPaymentId uniqueness (same invariant as bKash).
 */
@Controller('payments/piprapay')
export class PipraPayController {
  private readonly drizzleClaim?: PgwClaimDrizzleRepository;

  constructor(
    private readonly piprapay: PipraPayService,
    private readonly prisma: PrismaService,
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


  @Public()
  @RequiresFeature('gateway_piprapay')
  @RateLimitPolicy('checkout')
  @Post('create')
  async create(
    @Body() dto: { orderId: string; token?: string; email?: string },
    @CurrentUser() user?: { userId: string },
  ) {
    await assertGatewayUsableOnSurface(this.prisma, 'piprapay', 'storefront');
    const selected = this.drizzle();
    if (selected) {
      const reserved = await selected.repository.reservePayment(
        selected.tenantId,
        { orderId: dto.orderId, gatewayCode: 'piprapay' },
        (order) => {
          const ownsOrder = user?.userId && order.customerId === user.userId;
          const hasValidToken = dto.token && order.viewToken === dto.token;
          if (!ownsOrder && !hasValidToken) throw new NotFoundException('Order not found');
          const email = (dto.email || order.customerEmail || '').trim();
          if (!email) throw new BadRequestException('Email is required for PipraPay payment');
          const totalPaidOrPending = order.payments
            .filter((p) => p.status === PaymentStatus.PAID || p.status === PaymentStatus.PENDING)
            .reduce((sum, p) => sum + Number(p.amount), 0);
          const outstanding = Number(order.total) - totalPaidOrPending;
          if (outstanding <= 0) throw new BadRequestException('Order is already fully paid');
          return { amount: outstanding, email };
        },
      );
      if (!reserved) throw new NotFoundException('Order not found');
      return this.createWithReservation(
        { payment: reserved.payment, order: reserved.order, email: reserved.email as string },
        selected,
      );
    }
    const paymentRecord = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRawUnsafe('SELECT id FROM "Order" WHERE id = $1 FOR UPDATE', dto.orderId);
      const order = await tx.order.findFirst({
        where: { id: dto.orderId },
        select: {
          id: true, total: true, viewToken: true, customerId: true,
          guestName: true, guestPhone: true, customerEmail: true,
          customerFirstName: true, customerLastName: true, customerPhone: true,
          payments: { select: { amount: true, status: true } },
        },
      });
      if (!order) throw new NotFoundException('Order not found');
      const ownsOrder = user?.userId && order.customerId === user.userId;
      const hasValidToken = dto.token && order.viewToken === dto.token;
      if (!ownsOrder && !hasValidToken) throw new NotFoundException('Order not found');
      const email = (dto.email || order.customerEmail || '').trim();
      if (!email) throw new BadRequestException('Email is required for PipraPay payment');
      const totalPaidOrPending = order.payments
        .filter((p) => p.status === PaymentStatus.PAID || p.status === PaymentStatus.PENDING)
        .reduce((sum, p) => sum + Number(p.amount), 0);
      const outstanding = Number(order.total) - totalPaidOrPending;
      if (outstanding <= 0) throw new BadRequestException('Order is already fully paid');
      const payment = await tx.payment.create({
        data: { orderId: order.id, gatewayCode: 'piprapay', amount: outstanding, status: PaymentStatus.PENDING },
      });
      return { payment, order, email };
    });

    return this.createWithReservation(paymentRecord as any, null);
  }

  private async createWithReservation(
    paymentRecord: { payment: any; order: any; email: string },
    selected: ReturnType<PipraPayController['drizzle']>,
  ) {
    const appUrl = process.env['APP_URL'] || `http://localhost:${process.env['PORT'] || 4000}`;
    const storefrontUrl = process.env['STOREFRONT_URL'] || 'http://localhost:3000';
    const { payment, order, email } = paymentRecord;
    let created: { ppId: string; ppUrl: string };
    try {
      created = await this.piprapay.createPayment({
        amount: Number(payment.amount),
        fullName: order.guestName || [order.customerFirstName, order.customerLastName].filter(Boolean).join(' ') || 'Customer',
        emailAddress: email,
        mobileNumber: order.guestPhone || order.customerPhone || '',
        returnUrl: `${appUrl}/api/payments/piprapay/return`,
        webhookUrl: `${appUrl}/api/payments/piprapay/webhook`,
        metadata: { payment_id: payment.id, order_id: order.id },
      });
    } catch (err) {
      const markFailed = selected
        ? selected.repository.markFailed(selected.tenantId, payment.id)
        : this.prisma.payment.update({
            where: { id: payment.id },
            data: { status: PaymentStatus.FAILED },
          });
      await markFailed.catch((e) => Logger.error(`PipraPay: failed to mark payment failed: ${e}`, 'PipraPayController'));
      throw err;
    }
    try {
      if (selected) {
        await selected.repository.bindProviderPaymentId(
          selected.tenantId,
          payment.id,
          created.ppId,
        );
      } else {
        await this.prisma.payment.update({
          where: { id: payment.id },
          data: { providerPaymentId: created.ppId },
        });
      }
    } catch (err) {
      Logger.error(`PipraPay: providerPaymentId binding failed for payment ${payment.id}: ${err}`, 'PipraPayController');
      throw new InternalServerErrorException('Payment binding failed');
    }
    void storefrontUrl;
    return { ppId: created.ppId, ppUrl: created.ppUrl, redirectURL: created.ppUrl };
  }

  /** Shared verify-and-settle. Returns redirect info or null. */
  private async settle(ppId: string): Promise<{ orderId: string; viewToken: string | null } | null> {
    const verified = await this.piprapay.verifyPayment(ppId);
    if (verified?.status !== 'completed') return null;
    let result: { orderId: string; viewToken: string | null } | null = null;
    let paidPaymentId: string | null = null;
    const selected = this.drizzle();
    if (selected) {
      const settled = await selected.repository.settleClaim(
        selected.tenantId,
        { providerPaymentId: ppId, finalGatewayCode: 'piprapay' },
        (pending) => {
          const meta = typeof verified.metadata === 'string'
            ? (() => { try { return JSON.parse(verified.metadata); } catch { return {}; } })()
            : (verified.metadata ?? {});
          if (meta.payment_id && meta.payment_id !== pending.id) return null;
          if (verified.currency && verified.currency !== 'BDT') return null;
          if (Number(verified.amount) !== Number(pending.amount)) return null;
          return {
            transactionId: verified.transaction_id
              ? String(verified.transaction_id)
              : undefined,
          };
        },
      );
      if (settled.outcome === 'paid') {
        paidPaymentId = settled.paidPaymentId;
        if (settled.orderId) {
          result = { orderId: settled.orderId, viewToken: settled.viewToken };
        }
      } else if (settled.outcome === 'duplicate') {
        result = { orderId: settled.orderId, viewToken: null };
      }
      if (paidPaymentId) await this.paymentJournal?.tryPostOrderPayment(paidPaymentId);
      return result;
    }
    await this.prisma.$transaction(async (tx) => {
      const pending = await tx.payment.findFirst({
        where: { providerPaymentId: ppId, status: PaymentStatus.PENDING },
        select: { id: true, orderId: true, amount: true },
      });
      if (!pending) {
        const paid = await tx.payment.findFirst({
          where: { providerPaymentId: ppId, status: PaymentStatus.PAID },
          select: { orderId: true },
        });
        if (paid) result = { orderId: paid.orderId, viewToken: null };
        return;
      }
      const meta = typeof verified.metadata === 'string'
        ? (() => { try { return JSON.parse(verified.metadata); } catch { return {}; } })()
        : (verified.metadata ?? {});
      if (meta.payment_id && meta.payment_id !== pending.id) return;
      if (verified.currency && verified.currency !== 'BDT') return;
      if (Number(verified.amount) !== Number(pending.amount)) return;
      const updated = await tx.payment.updateMany({
        where: { id: pending.id, status: PaymentStatus.PENDING },
        data: {
          status: PaymentStatus.PAID,
          transactionId: verified.transaction_id ? String(verified.transaction_id) : undefined,
          gatewayCode: 'piprapay',
          verifiedAt: new Date(),
          verificationSource: 'auto',
        },
      });
      if (updated.count === 0) { result = { orderId: pending.orderId, viewToken: null }; return; }
      paidPaymentId = pending.id;
      const paidAgg = await tx.payment.aggregate({
        where: { orderId: pending.orderId, status: PaymentStatus.PAID },
        _sum: { amount: true },
      });
      const orderData = await tx.order.findFirst({
        where: { id: pending.orderId },
        select: { total: true, viewToken: true },
      });
      if (orderData) {
        result = { orderId: pending.orderId, viewToken: orderData.viewToken };
        await tx.order.update({
          where: { id: pending.orderId },
          data: {
            paymentStatus: Number(paidAgg._sum.amount || 0) >= Number(orderData.total)
              ? PaymentStatus.PAID : PaymentStatus.PARTIAL_PAID,
          },
          select: { id: true },
        });
      }
    });
    if (paidPaymentId) await this.paymentJournal?.tryPostOrderPayment(paidPaymentId);
    return result;
  }

  @Public()
  @RateLimitPolicy('checkout')
  @Post('webhook')
  async webhook(@Body() body: any) {
    const ppId = body?.pp_id ? String(body.pp_id) : '';
    if (ppId) {
      try { await this.settle(ppId); }
      catch (err) { Logger.error(`PipraPay webhook error: ${err}`, 'PipraPayController'); }
    }
    return { received: true };
  }

  @Public()
  @RateLimitPolicy('checkout')
  @Get('return')
  async returnFromProvider(@Query() query: any, @Res() res: FastifyReply) {
    const storefrontUrl = process.env['STOREFRONT_URL'] || 'http://localhost:3000';
    const ppId = query?.transaction_ref || query?.pp_id;
    try {
      const settled = ppId ? await this.settle(String(ppId)) : null;
      if (settled?.viewToken) {
        res.redirect(`${storefrontUrl}/checkout/thank-you?orderId=${settled.orderId}&t=${settled.viewToken}`);
        return;
      }
      if (settled) { res.redirect(`${storefrontUrl}/checkout/thank-you`); return; }
    } catch (err) {
      Logger.error(`PipraPay return error: ${err}`, 'PipraPayController');
    }
    res.redirect(`${storefrontUrl}/checkout/thank-you?pending=true`);
  }
}
