import {
  Controller,
  Post,
  Body,
  Req,
  Res,
  HttpCode,
  HttpStatus,
  UnauthorizedException,
  InternalServerErrorException,
  HttpException,
  Logger,
  Optional,
  Inject,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import { CourierWebhookService } from './courier-webhook.service';
import { WebhookAttemptService } from './webhook-attempt.service';
import { Public } from '../common/decorators/public.decorator';
import { PrismaService } from '../prisma/prisma.service';
import {
  WebhookAttemptOutcome,
  WebhookAttemptStage,
} from '../database/shared-types';
import type { FastifyRequest, FastifyReply } from 'fastify';
import {
  SteadfastCredentialSetsService,
} from './steadfast-credential-sets.service';
import { CourierAccountsService } from './courier-accounts.service';
import {
  timingSafeEqualText,
  verifyRawHmacSha256Hex,
} from './webhook-verifier';
import { redactSecrets } from './courier-manager.service';
import {
  inboundCorrelationId,
} from '../common/middleware/correlation-id.middleware';
import { clientIpFromRequest } from '../common/client-ip';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import {
  CourierManagerPinnedDrizzleRepository,
  courierManagerPinned,
} from './courier-manager-pinned-drizzle.repository';

/**
 * Pathao's published, merchant-independent webhook integration token that every
 * merchant URL must echo in the X-Pathao-Merchant-Webhook-Integration-Secret
 * response header. It is a fixed constant (identical for all merchants), NOT
 * the merchant's registered webhook secret — it must never be used to validate
 * the inbound X-PATHAO-Signature, since anyone could replay it.
 */
export const PATHAO_WEBHOOK_INTEGRATION_SECRET = 'f3992ecc-59da-4cbe-a049-a13da2018d51';

type AuthDecision =
  | {
      result: 'MATCHED';
      /** Matched courier account (F-2); null/absent = legacy row or env. */
      accountId?: string | null;
      /** Echo value for Pathao/Carrybee, resolved from the MATCHED account. */
      echoSecret?: string;
    }
  | { result: 'UNCONFIGURED'; detail: string; echoSecret?: string }
  | { result: 'MISSING' | 'MISMATCH'; detail: string };

interface WebhookSecretCandidate {
  accountId: string | null;
  webhookSecret?: string;
  pathaoIntegrationSecret?: string;
}

@Controller('webhooks/courier')
export class CourierWebhookController {
  private readonly pinnedRepo?: CourierManagerPinnedDrizzleRepository;

  /** Pinned legs on parameterized SQL (wave-3 Prisma removal). */
  private pinnedDb(): any {
    return courierManagerPinned(this.pinnedRepo);
  }

  private readonly logger = new Logger(CourierWebhookController.name);

  constructor(
    private readonly svc: CourierWebhookService,
    private readonly prisma: PrismaService,
    private readonly attempts: WebhookAttemptService,
    @Optional() private readonly steadfastSets?: SteadfastCredentialSetsService,
    @Optional() private readonly courierAccounts?: CourierAccountsService,
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
  ) {
    this.pinnedRepo = database
      ? new CourierManagerPinnedDrizzleRepository(database)
      : undefined;
  }

  private extractSourceIp(req: FastifyRequest): string {
    // Fastify-resolved req.ip under trusted proxy ranges; never the
    // client-forgeable leftmost X-Forwarded-For entry.
    return clientIpFromRequest(req);
  }

  /**
   * Task 4: the stored/logged path MUST NOT contain the query string —
   * RedX authenticates via `?token=`, and persisting req.url verbatim would
   * write the secret into WebhookAttempt rows and logs.
   */
  private cleanPath(req: FastifyRequest): string {
    return String(req.url || '').split('?')[0];
  }

  /**
   * Task 4: HMAC input bytes. The preParsing hook (WebhookRawBodyCapture)
   * stashes the exact received bytes on the request; direct/unit-test calls
   * without it fall back to re-serialization (documented, byte-inexact).
   */
  private rawBodyOf(req: FastifyRequest, body: unknown): string {
    const raw = (req as unknown as { rawBody?: unknown }).rawBody;
    if (typeof raw === 'string') return raw;
    if (Buffer.isBuffer(raw)) return raw.toString('utf8');
    return typeof body === 'string' ? body : JSON.stringify(body ?? {});
  }

  private idempotencyKeyOf(req: FastifyRequest): string | undefined {
    const raw = req.headers['idempotency-key'];
    const key = (Array.isArray(raw) ? raw[0] : raw)?.trim();
    return key ? key : undefined;
  }

  private queryTokenOf(req: FastifyRequest): string | undefined {
    const q = (req as unknown as { query?: Record<string, unknown> }).query;
    const token = q?.['token'];
    return typeof token === 'string' && token.length > 0 ? token : undefined;
  }

  private isUniqueViolation(err: unknown): boolean {
    return (err as { code?: string })?.code === 'P2002';
  }

  private async storedSecret(courier: string): Promise<string | undefined> {
    const creds = await this.pinnedDb().courierCredentials.findFirst({
      where: { courier },
    });
    const secret = creds?.webhookSecret?.trim();
    return secret ? secret : undefined;
  }


  /**
   * F-2 fix (2026-12-10): webhook secret candidates for Pathao/RedX/Carrybee
   * — every courier ACCOUNT's encrypted webhookSecret (booking account
   * first when the consignment resolves to one, then default/oldest),
   * then the legacy CourierCredentials row. Previously only the legacy row
   * was read, so an account-only secret meant UNCONFIGURED
   * accept-without-verification and a second account's secret never
   * validated. Secrets are compared in constant time per candidate and
   * never logged; the matched candidate also supplies the echo secret.
   */
  private async secretCandidates(
    courier: string,
    consignmentId?: string,
  ): Promise<WebhookSecretCandidate[]> {
    const accounts = this.courierAccounts
      ? await this.courierAccounts.webhookSecretCandidates(courier)
      : [];
    let ordered = accounts;
    if (consignmentId && accounts.length > 1) {
      const dispatch = await this.pinnedDb().dispatch
        ?.findFirst?.({
          where: { courier, consignmentId },
          select: { credentialSetId: true },
        })
        .catch(() => null);
      const preferredId = (dispatch as any)?.credentialSetId;
      if (typeof preferredId === 'string' && preferredId) {
        ordered = [...accounts].sort((a, b) =>
          a.accountId === preferredId ? -1 : b.accountId === preferredId ? 1 : 0,
        );
      }
    }
    const legacy = await this.pinnedDb().courierCredentials.findFirst({
      where: { courier },
    });
    const legacySecret = legacy?.webhookSecret?.trim();
    const legacyIntegration = legacy?.pathaoIntegrationSecret?.trim();
    return [
      ...ordered,
      ...(legacySecret || legacyIntegration
        ? [
            {
              accountId: null,
              ...(legacySecret ? { webhookSecret: legacySecret } : {}),
              ...(legacyIntegration
                ? { pathaoIntegrationSecret: legacyIntegration }
                : {}),
            },
          ]
        : []),
    ];
  }

  private unconfiguredDetail(courier: string, hint: string): string {
    return `${courier} webhook token not configured — rejected (fail closed). ${hint}`;
  }

  /**
   * Steadfast (per docs): every request carries `Authorization: Bearer <token>`
   * AND `X-Signature: HMAC-SHA256(raw body, token)`. When a token is
   * configured the HMAC is the ONLY accepted proof — a Bearer match alone is
   * NOT a fallback (owner: Bearer fallback ONLY when no token configured).
   * With no token configured the request is REJECTED (fail closed,
   * 2026-12-11): an unconfigured courier must never be able to forge
   * delivery/payment status updates.
   *
   * Task 8: ANY configured set verifies (the booking record's set is tried
   * first via consignment lookup, then every other set, then legacy).
   */
  private async authenticateSteadfast(
    req: FastifyRequest,
    rawBody: string,
    consignmentId?: string,
  ): Promise<AuthDecision> {
    if (this.steadfastSets) {
      const preferred = consignmentId
        ? await this.steadfastSets.findSetForConsignment(consignmentId).catch(() => null)
        : null;
      const verdict = await this.steadfastSets.verifyWebhook(
        rawBody,
        req.headers['x-signature'],
        preferred,
      );
      if (verdict.matched) return { result: 'MATCHED' };
      // Distinguish "nothing configured" (fail-closed reject) from a real
      // mismatch (401): any set secret OR the legacy secret counts.
      const sets = await this.steadfastSets.listSets().catch(() => []);
      const legacy = await this.storedSecret('steadfast');
      if (sets.every((s: any) => !s.hasWebhook) && !legacy) {
        return {
          result: 'UNCONFIGURED',
          detail: this.unconfiguredDetail(
            'Steadfast',
            'Set the webhook token in courier settings (Steadfast panel → webhook URL) to enable HMAC verification.',
          ),
        };
      }
      return { result: 'MISMATCH', detail: 'HMAC signature verification failed' };
    }
    const secret = await this.storedSecret('steadfast');
    if (!secret) {
      return {
        result: 'UNCONFIGURED',
        detail: this.unconfiguredDetail(
          'Steadfast',
          'Set the webhook token in courier settings (Steadfast panel → webhook URL) to enable HMAC verification.',
        ),
      };
    }
    try {
      verifyRawHmacSha256Hex(rawBody, req.headers['x-signature'], secret);
      return { result: 'MATCHED' };
    } catch {
      return { result: 'MISMATCH', detail: 'HMAC signature verification failed' };
    }
  }

  /**
   * Pathao (per docs): X-PATHAO-Signature carries the merchant-registered
   * secret VERBATIM (no HMAC) — constant-time compare, never the public
   * integration constant.
   */
  private async authenticatePathao(
    req: FastifyRequest,
    consignmentId?: string,
  ): Promise<AuthDecision> {
    const candidates = await this.secretCandidates('pathao', consignmentId);
    const withSecret = candidates.filter((c) => c.webhookSecret);
    // Echo resolution (matched account first, then any configured
    // integration secret, then the published constant) — computed here so
    // the handler never re-reads only the legacy row (F-2).
    const anyIntegration = candidates.find(
      (c) => c.pathaoIntegrationSecret,
    )?.pathaoIntegrationSecret;
    if (withSecret.length === 0) {
      return {
        result: 'UNCONFIGURED',
        detail: this.unconfiguredDetail(
          'Pathao',
          'Put the exact Secret from Pathao Webhook Integration page into the Webhook Secret box to enable verification.',
        ),
        echoSecret: anyIntegration || PATHAO_WEBHOOK_INTEGRATION_SECRET,
      };
    }
    const presented = req.headers['x-pathao-signature'];
    let matched: WebhookSecretCandidate | undefined;
    // Try EVERY candidate (no early exit) so timing does not reveal which
    // account matched; first match in candidate order wins for the echo.
    for (const candidate of withSecret) {
      if (
        typeof presented === 'string' &&
        presented.length > 0 &&
        timingSafeEqualText(presented, candidate.webhookSecret as string) &&
        !matched
      ) {
        matched = candidate;
      }
    }
    if (!matched) {
      return { result: 'MISMATCH', detail: 'Signature does not match the registered webhook secret' };
    }
    return {
      result: 'MATCHED',
      accountId: matched.accountId,
      echoSecret:
        matched.pathaoIntegrationSecret ||
        anyIntegration ||
        PATHAO_WEBHOOK_INTEGRATION_SECRET,
    };
  }

  /**
   * Carrybee: TWO documented header names — `X-Carrybee-Webhook-Signature`
   * (webhooks doc) and `X-CB-Webhook-Integration-Header` (API webhook-
   * integration doc). Verify WHICHEVER arrives; when both arrive, both must
   * match (a half-forged request is still forged).
   */
  private async authenticateCarrybee(
    req: FastifyRequest,
    consignmentId?: string,
  ): Promise<AuthDecision> {
    const candidates = (await this.secretCandidates('carrybee', consignmentId)).filter(
      (c) => c.webhookSecret,
    );
    if (candidates.length === 0) {
      return {
        result: 'UNCONFIGURED',
        detail: this.unconfiguredDetail(
          'Carrybee',
          'Set the webhook secret from the Carrybee Webhook Integration page to enable verification.',
        ),
        echoSecret: '',
      };
    }
    const presented = [
      req.headers['x-carrybee-webhook-signature'],
      req.headers['x-cb-webhook-integration-header'],
    ].filter((h): h is string => typeof h === 'string' && h.length > 0);
    if (presented.length === 0) {
      return { result: 'MISSING', detail: 'Carrybee signature header not provided' };
    }
    // Both headers (when both arrive) must match the SAME account's secret:
    // header A matching account 1 and header B matching account 2 is still
    // a half-forged request.
    let matched: WebhookSecretCandidate | undefined;
    for (const candidate of candidates) {
      const ok = presented.every((h) =>
        timingSafeEqualText(h, candidate.webhookSecret as string),
      );
      if (ok && !matched) matched = candidate;
    }
    if (!matched) {
      return { result: 'MISMATCH', detail: 'Signature does not match stored secret' };
    }
    return {
      result: 'MATCHED',
      accountId: matched.accountId,
      echoSecret: matched.webhookSecret,
    };
  }

  /**
   * RedX dual (owner-approved; docs show only the ?token= callback style):
   * HMAC over the raw body when the signature header is present, ELSE the
   * `?token=` query value compared in constant time. The token is NEVER
   * logged or persisted (see cleanPath). Per-env callback URL holds the
   * token; the stored per-courier secret takes precedence when both exist.
   */
  private async authenticateRedx(
    req: FastifyRequest,
    rawBody: string,
    consignmentId?: string,
  ): Promise<AuthDecision> {
    const stored = (await this.secretCandidates('redx', consignmentId)).filter(
      (c) => c.webhookSecret,
    );
    // Env fallback only when NO stored secret exists (account or legacy) —
    // same precedence as before F-2, extended to account secrets.
    const envSecret =
      stored.length === 0
        ? process.env['REDX_WEBHOOK_SECRET']?.trim() || undefined
        : undefined;
    const candidates: WebhookSecretCandidate[] = envSecret
      ? [{ accountId: null, webhookSecret: envSecret }]
      : stored;
    const hmacHeader = req.headers['x-redx-signature'];
    const hasHmacHeader = typeof hmacHeader === 'string' && hmacHeader.length > 0;
    const queryToken = this.queryTokenOf(req);

    if (candidates.length === 0) {
      return {
        result: 'UNCONFIGURED',
        detail: this.unconfiguredDetail(
          'RedX',
          'Set the webhook secret (courier settings, or REDX_WEBHOOK_SECRET) matching the token in your RedX callback URL to enable verification.',
        ),
      };
    }
    if (hasHmacHeader) {
      let matched: WebhookSecretCandidate | undefined;
      for (const candidate of candidates) {
        try {
          verifyRawHmacSha256Hex(
            rawBody,
            hmacHeader,
            candidate.webhookSecret as string,
          );
          if (!matched) matched = candidate;
        } catch {
          continue;
        }
      }
      return matched
        ? { result: 'MATCHED', accountId: matched.accountId }
        : { result: 'MISMATCH', detail: 'HMAC signature verification failed' };
    }
    if (queryToken !== undefined) {
      let matched: WebhookSecretCandidate | undefined;
      for (const candidate of candidates) {
        if (
          timingSafeEqualText(queryToken, candidate.webhookSecret as string) &&
          !matched
        ) {
          matched = candidate;
        }
      }
      return matched
        ? { result: 'MATCHED', accountId: matched.accountId }
        : { result: 'MISMATCH', detail: 'Callback token verification failed' };
    }
    return { result: 'MISSING', detail: 'RedX signature header and callback token both missing' };
  }

  private authOutcomeFromResult(result: string): WebhookAttemptOutcome {
    switch (result) {
      case 'MISSING': return WebhookAttemptOutcome.AUTH_HEADER_MISSING;
      case 'INVALID_FORMAT': return WebhookAttemptOutcome.AUTH_FORMAT_INVALID;
      case 'CREDENTIAL_MISSING':
      case 'UNCONFIGURED':
      case 'MISMATCH': return WebhookAttemptOutcome.AUTH_FAILED;
      default: return WebhookAttemptOutcome.UNKNOWN_ERROR;
    }
  }

  private async safeStartAttempt(
    courier: string,
    path: string,
    correlationId: string,
    sourceIp: string,
    idempotencyKey?: string,
  ): Promise<{ id: string; receivedAt: Date } | null> {
    try {
      return await this.attempts.startAttempt(courier, path, correlationId, sourceIp, idempotencyKey);
    } catch (err) {
      if (this.isUniqueViolation(err)) throw err;
      this.logger.warn(`Webhook attempt start failed for ${courier}: ${(err as Error).message?.slice(0, 200)}`);
      return null;
    }
  }

  private async safeCompleteAttempt(
    id: string | null,
    params: {
      responseStatus?: number;
      outcome: WebhookAttemptOutcome;
      failureStage?: WebhookAttemptStage;
      authResult?: string;
      notificationType?: string;
      consignmentId?: string;
      invoice?: string;
      courierEvent?: string;
      message?: string;
      isDuplicate?: boolean;
      durationMs?: number;
    },
  ): Promise<void> {
    if (!id) return;
    try {
      await this.attempts.completeAttempt(id, params);
    } catch (err) {
      this.logger.warn(`Webhook attempt completion failed: ${(err as Error).message?.slice(0, 200)}`);
    }
  }

  /**
   * Shared tail of every handler: claim the Idempotency-Key (P2002 → 2xx
   * no-reprocess), run the service, and enforce the status discipline —
   * HttpExceptions keep their 4xx (recorded as PAYLOAD_INVALID /
   * ORDER_NOT_FOUND), ONLY non-HTTP/transient failures become 5xx.
   */
  private async processWebhook(opts: {
    courier: string;
    auth: AuthDecision;
    idempotencyKey: string | undefined;
    path: string;
    correlationId: string;
    sourceIp: string;
    startedAt: number;
    successStatus: number;
    meta: { notificationType?: string; consignmentId?: string; invoice?: string; courierEvent?: string };
    run: () => Promise<{ status: string; message?: string } | unknown>;
  }): Promise<unknown> {
    const { courier, auth, idempotencyKey, path, correlationId, sourceIp, startedAt, successStatus, meta, run } = opts;

    // FAIL CLOSED (2026-12-11): UNCONFIGURED (no webhook secret set
    // for this courier/account) rejects exactly like a mismatch.
    // Accepting unverified webhooks let anyone who knows a tenant
    // host + consignment id forge delivered/paid status. The detail
    // (with the setup hint) is persisted on the attempt row and the
    // settings banner flags the unconfigured courier; the response
    // stays the generic 401 so callers learn nothing.
    if (
      auth.result === 'MISSING' ||
      auth.result === 'MISMATCH' ||
      auth.result === 'UNCONFIGURED'
    ) {
      if (auth.result === 'UNCONFIGURED') {
        this.logger.warn(`[webhook] ${courier}: ${auth.detail}`);
      }
      const outcome = this.authOutcomeFromResult(auth.result);
      const attempt = await this.safeStartAttempt(courier, path, correlationId, sourceIp);
      await this.safeCompleteAttempt(attempt?.id ?? null, {
        responseStatus: 401,
        outcome,
        failureStage: WebhookAttemptStage.AUTH,
        authResult: auth.detail,
        ...meta,
        durationMs: Date.now() - startedAt,
      });
      throw new UnauthorizedException('Invalid webhook signature');
    }

    if (idempotencyKey) {
      try {
        const attempt = await this.attempts.startAttempt(
          courier, path, correlationId, sourceIp, idempotencyKey,
        );
        return await this.runAndComplete({
          attemptId: attempt.id, courier, startedAt, successStatus, meta,
          authResult: 'MATCHED',
          run,
        });
      } catch (err) {
        if (this.isUniqueViolation(err)) {
          this.logger.warn(
            `[webhook] ${courier}: duplicate Idempotency-Key ignored (no reprocess) [${correlationId}]`,
          );
          try {
            await this.attempts.logAttempt({
              courier,
              path,
              responseStatus: successStatus,
              outcome: WebhookAttemptOutcome.SUCCESS,
              authResult: 'MATCHED',
              ...meta,
              message: 'Duplicate Idempotency-Key — replay ignored, original processing kept',
              isDuplicate: true,
              correlationId,
              sourceIp,
              durationMs: Date.now() - startedAt,
            });
          } catch {
            // Diagnostics must never break the 2xx contract.
          }
          return { status: 'success', message: 'Duplicate webhook ignored', duplicate: true };
        }
        this.logger.warn(`Webhook attempt start failed for ${courier}: ${(err as Error).message?.slice(0, 200)}`);
      }
    }

    const attempt = await this.safeStartAttempt(courier, path, correlationId, sourceIp);
    return await this.runAndComplete({
      attemptId: attempt?.id ?? null, courier, startedAt, successStatus, meta,
      authResult: 'MATCHED',
      run,
    });
  }

  private async runAndComplete(opts: {
    attemptId: string | null;
    courier: string;
    startedAt: number;
    successStatus: number;
    meta: { notificationType?: string; consignmentId?: string; invoice?: string; courierEvent?: string };
    authResult: string;
    run: () => Promise<unknown>;
  }): Promise<unknown> {
    try {
      const result = await opts.run();
      const message =
        result && typeof result === 'object' && 'message' in result
          ? String((result as { message: unknown }).message ?? '').slice(0, 500)
          : undefined;
      await this.safeCompleteAttempt(opts.attemptId, {
        responseStatus: opts.successStatus,
        outcome: WebhookAttemptOutcome.SUCCESS,
        authResult: opts.authResult,
        ...opts.meta,
        message,
        durationMs: Date.now() - opts.startedAt,
      });
      return result;
    } catch (err) {
      // 404-race (owner-locked: keep 404, do NOT convert to 202/5xx).
      // Per-courier retry docs: Steadfast EXPLICIT — "A 4xx answer is not
      // retried" (SteadFast Webhooks Docs, Answers and retries); Pathao /
      // RedX / Carrybee webhook docs are SILENT on retry (ASSUMED no 4xx
      // retry — no contrary statement found in the 7 doc files). The miss
      // stays LOUD (service logger.warn + ORDER_NOT_FOUND attempt row +
      // webhook-attempts UI) with manual-dispatch backfill as mitigation.
      if (err instanceof HttpException) {
        const status = err.getStatus();
        const outcome =
          status === 404
            ? WebhookAttemptOutcome.ORDER_NOT_FOUND
            : status >= 400 && status < 500
              ? WebhookAttemptOutcome.PAYLOAD_INVALID
              : WebhookAttemptOutcome.PROCESSING_ERROR;
        await this.safeCompleteAttempt(opts.attemptId, {
          responseStatus: status,
          outcome,
          failureStage:
            status === 404
              ? WebhookAttemptStage.ORDER_RESOLUTION
              : status >= 400 && status < 500
                ? WebhookAttemptStage.PAYLOAD
                : WebhookAttemptStage.PROCESSING,
          authResult: opts.authResult,
          ...opts.meta,
          message: redactSecrets(err.message)?.slice(0, 500),
          durationMs: Date.now() - opts.startedAt,
        });
        throw err;
      }
      await this.safeCompleteAttempt(opts.attemptId, {
        responseStatus: 500,
        outcome: WebhookAttemptOutcome.PROCESSING_ERROR,
        failureStage: WebhookAttemptStage.PROCESSING,
        authResult: opts.authResult,
        ...opts.meta,
        message: redactSecrets((err as Error).message)?.slice(0, 500),
        durationMs: Date.now() - opts.startedAt,
      });
      throw new InternalServerErrorException('Webhook processing failed');
    }
  }

  private baseContext(req: FastifyRequest) {
    return {
      // Preserve the inbound correlation id (Go courier forward stamps
      // x-correlation-id; direct courier deliveries usually carry
      // none) so attempt/event rows trace back to the Go intake log.
      correlationId: inboundCorrelationId(req.headers) ?? randomUUID(),
      sourceIp: this.extractSourceIp(req),
      path: this.cleanPath(req),
      idempotencyKey: this.idempotencyKeyOf(req),
      startedAt: Date.now(),
    };
  }

  @Public()
  @Post('steadfast')
  @HttpCode(HttpStatus.OK)
  async steadfast(
    @Body() body: Record<string, unknown>,
    @Req() req: FastifyRequest,
  ) {
    const ctx = this.baseContext(req);
    const rawBody = this.rawBodyOf(req, body);
    const notificationType = (body['notification_type'] as string) || (body['status'] as string) || '';
    const consignmentId = String(body['consignment_id'] ?? '').trim();
    const invoice = String(body['invoice'] ?? '').trim();
    const auth = await this.authenticateSteadfast(req, rawBody, consignmentId || undefined);

    this.logger.log(`Steadfast webhook received [${ctx.correlationId}]`);
    return this.processWebhook({
      courier: 'steadfast',
      auth,
      idempotencyKey: ctx.idempotencyKey,
      path: ctx.path,
      correlationId: ctx.correlationId,
      sourceIp: ctx.sourceIp,
      startedAt: ctx.startedAt,
      successStatus: 200,
      meta: {
        notificationType: notificationType || undefined,
        consignmentId: consignmentId || undefined,
        invoice: invoice || undefined,
      },
      run: () => this.svc.handleSteadfast(body),
    });
  }

  @Public()
  @Post('pathao')
  async pathao(
    @Body() body: Record<string, unknown>,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) res: FastifyReply,
  ) {
    const ctx = this.baseContext(req);
    const event = (body['event'] as string) || '';
    const consignmentId = String(body['consignment_id'] ?? '').trim();
    const auth = await this.authenticatePathao(req, consignmentId || undefined);

    // Security: echo the integration secret ONLY after auth passes
    // (MATCHED). On MISSING/MISMATCH/UNCONFIGURED the 401 path must
    // carry NO secret headers — setting the
    // echo before auth would disclose the custom secret to unauthenticated
    // callers who could then forge webhooks. The value comes from the
    // MATCHED account (F-2), resolved inside authenticatePathao.
    if (auth.result === 'MATCHED') {
      res.header(
        'X-Pathao-Merchant-Webhook-Integration-Secret',
        auth.echoSecret || PATHAO_WEBHOOK_INTEGRATION_SECRET,
      );
      res.status(202);
    }
    // Task 1 (owner-locked, paid = DELIVERED + money): the Pathao order.paid
    // sample carries invoice_id (no amount) — store it on the WebhookAttempt
    // row (dedicated settlement-matching store, no new tables) so the
    // settlement feed can match the payment to the order.
    const pathaoInvoice = String(body['invoice_id'] ?? '').trim();

    this.logger.log(`Pathao webhook received [${ctx.correlationId}]`);
    return this.processWebhook({
      courier: 'pathao',
      auth,
      idempotencyKey: ctx.idempotencyKey,
      path: ctx.path,
      correlationId: ctx.correlationId,
      sourceIp: ctx.sourceIp,
      startedAt: ctx.startedAt,
      successStatus: 202,
      meta: {
        notificationType: event || undefined,
        consignmentId: consignmentId || undefined,
        invoice: pathaoInvoice || undefined,
      },
      run: () => this.svc.handlePathao(body),
    });
  }

  @Public()
  @Post('redx')
  @HttpCode(HttpStatus.OK)
  async redx(
    @Body() body: Record<string, unknown>,
    @Req() req: FastifyRequest,
  ) {
    const ctx = this.baseContext(req);
    const rawBody = this.rawBodyOf(req, body);
    const trackingNumber = String(body['tracking_number'] ?? '').trim();
    const auth = await this.authenticateRedx(
      req,
      rawBody,
      trackingNumber || undefined,
    );
    // Task 1: the RedX `paid` money event carries the merchant invoice id —
    // store it on the WebhookAttempt row (dedicated store, no new tables) so
    // the settlement feed can match the payment to the order. Paid now also
    // advances the delivery workflow (DELIVERED + Delivered, owner lock).
    const invoiceNumber = String(body['invoice_number'] ?? '').trim();

    this.logger.log(`RedX webhook received [${ctx.correlationId}]`);
    return this.processWebhook({
      courier: 'redx',
      auth,
      idempotencyKey: ctx.idempotencyKey,
      path: ctx.path,
      correlationId: ctx.correlationId,
      sourceIp: ctx.sourceIp,
      startedAt: ctx.startedAt,
      successStatus: 200,
      meta: {
        consignmentId: trackingNumber || undefined,
        invoice: invoiceNumber || undefined,
      },
      run: () => this.svc.handleRedx(body),
    });
  }

  @Public()
  @Post('carrybee')
  async carrybee(
    @Body() body: Record<string, unknown>,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) res: FastifyReply,
  ) {
    const ctx = this.baseContext(req);
    const event = (body['event'] as string) || '';
    const consignmentId = String(body['consignment_id'] ?? '').trim();
    const auth = await this.authenticateCarrybee(req, consignmentId || undefined);

    // Security (HIGH): the X-CB echo value IS the webhook auth secret.
    // Set it ONLY when auth.result is MATCHED — never on
    // FAILED/MISMATCH/MISSING/UNCONFIGURED. The 401 passthrough
    // keeps response headers, so a pre-auth echo would disclose the secret
    // to anonymous callers and enable webhook forgery. The value is the
    // MATCHED account's secret (F-2), resolved inside authenticateCarrybee.
    if (auth.result === 'MATCHED') {
      res.header('X-CB-Webhook-Integration-Header', auth.echoSecret || '');
      res.status(202);
    }
    // Task 1 (owner-locked, paid = DELIVERED + money): Carrybee mirrors the
    // Pathao order.* vocabulary — order.paid carries the settlement money
    // identifiers (invoice_id + payment_status). Stored on the WebhookAttempt
    // row (no new tables) for settlement matching.
    const carrybeeInvoice = String(
      body['invoice_id'] ?? body['invoice_number'] ?? '',
    ).trim();

    this.logger.log(`Carrybee webhook received [${ctx.correlationId}]`);
    return this.processWebhook({
      courier: 'carrybee',
      auth,
      idempotencyKey: ctx.idempotencyKey,
      path: ctx.path,
      correlationId: ctx.correlationId,
      sourceIp: ctx.sourceIp,
      startedAt: ctx.startedAt,
      successStatus: 202,
      meta: {
        notificationType: event || undefined,
        consignmentId: consignmentId || undefined,
        invoice: carrybeeInvoice || undefined,
      },
      run: () => this.svc.handleCarrybee(body),
    });
  }
}
