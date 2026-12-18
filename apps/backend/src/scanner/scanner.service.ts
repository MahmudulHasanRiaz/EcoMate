import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import {
  SHADOW_COMPARE,
  shadowReadOrNull,
  type ShadowCompareService,
} from '../database/shadow';
import { getTenantContext } from '../tenancy/tenant-context';
import {
  ScannerDrizzleRepository,
  selectScannerReads,
} from './scanner-drizzle.repository';
import { PrismaService } from '../prisma/prisma.service';
import { resolveScanIdentifier } from './scanner-resolver';
import {
  ScanActor,
  ScanPurposeDescriptor,
  ScanPurposeHandler,
  ScanPurposeId,
  ScanResult,
} from './scanner.types';

export const SCAN_PURPOSE_HANDLERS = Symbol('SCAN_PURPOSE_HANDLERS');

/**
 * Scanner engine — purpose registry + dispatch. Contains NO business logic
 * of its own: every mutation lives in a purpose handler (or the domain
 * service it delegates to). New purposes are registered in the module
 * providers; this engine never changes.
 */
@Injectable()
export class ScannerService {
  private readonly logger = new Logger(ScannerService.name);
  private readonly handlers = new Map<ScanPurposeId, ScanPurposeHandler>();

  private readonly drizzleReads?: ScannerDrizzleRepository;
  constructor(
    private readonly prisma: PrismaService,
    @Inject(SCAN_PURPOSE_HANDLERS) handlers: ScanPurposeHandler[],
    // Drizzle read path (packet12-C, 'scanner.reads', flag-off).
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional() @Inject(CLOSURE_FLAGS) private flags?: ClosureFlagsService,
    @Optional()
    @Inject(SHADOW_COMPARE)
    private shadow?: ShadowCompareService,
  ) {
    this.drizzleReads = database
      ? new ScannerDrizzleRepository(database)
      : undefined;
    for (const handler of handlers) {
      this.handlers.set(handler.purpose, handler);
    }
    this.logger.log(
      `Scanner engine initialised with purposes: ${[...this.handlers.keys()].join(', ')}`,
    );
  }

  listPurposes(): ScanPurposeDescriptor[] {
    return [...this.handlers.values()].map((h) => ({
      purpose: h.purpose,
      label: h.label,
      description: h.description,
    }));
  }

  /**
   * Resolve a scanned identifier WITHOUT mutating anything. With a purpose,
   * the purpose's own resolution strategy applies (e.g. ORDER_STATUS
   * rejects Return Orders); without one, the generic resolver runs.
   */
  async resolve(
    purpose: ScanPurposeId | undefined,
    identifier: string,
  ): Promise<ReturnType<typeof resolveScanIdentifier>> {
    const handler = purpose ? this.handlers.get(purpose) : undefined;
    if (handler) return handler.resolve(identifier);
    const drizzle = selectScannerReads(this.flags, this.drizzleReads);
    if (drizzle) {
      return resolveScanIdentifier(this.prisma, identifier, drizzle);
    }
    // Packet50-G shadow (OFF): generic resolve is read-only;
    // execute()/purpose handlers are never shadowed/dual-executed.
    const tenantId = getTenantContext()?.tenantId;
    const repo = this.drizzleReads;
    const prismaRead = () =>
      resolveScanIdentifier(this.prisma, identifier, null);
    return (
      shadowReadOrNull(
        this.shadow,
        'scanner.reads',
        tenantId,
        prismaRead,
        repo && tenantId
          ? () =>
              resolveScanIdentifier(this.prisma, identifier, {
                repository: repo,
                tenantId,
              })
          : null,
      ) ?? prismaRead()
    );
  }

  async execute(
    purpose: ScanPurposeId,
    params: {
      identifier: string;
      dispatchId?: string;
      dispatchIds?: string[];
      orderId?: string;
      orderIds?: string[];
      targetStatusId?: string;
      returnId?: string;
      exchangeId?: string;
      /** Confirmed receive lines (damage split included) — never stripped. */
      items?: Array<{
        productId: string;
        variantId?: string | null;
        quantity: number;
        damagedQuantity?: number;
      }>;
    },
    actor: ScanActor,
  ): Promise<ScanResult> {
    const handler = this.handlers.get(purpose);
    if (!handler) {
      return {
        status: 'error',
        identifier: params.identifier,
        title: 'Unknown scan purpose',
        message: `Unknown scan purpose "${purpose}".`,
      };
    }
    return handler.execute(params, actor);
  }
}
