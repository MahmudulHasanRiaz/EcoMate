// ── Provider-scoped column mapping (§12).
//
// Safety rules (frozen): a manual mapping is stored as a CANDIDATE
// (active=false) and only becomes effective after an explicit, audited
// "always use this mapping". Two active columns claiming the same canonical
// field ⇒ ambiguity: both stay/become inactive, the conflict is surfaced, and
// the parser applies nothing (fail-closed) — an ambiguous mapping can never
// propagate silently, and a mapping never changes format detection.

import { BadRequestException, Injectable } from '@nestjs/common';

import { PrismaService } from '../prisma/prisma.service';
import { CourierSettlementActivityService } from './activity.service';
import { getDescriptor } from './parsing/descriptors';
import type { ParseAlias } from './parsing/invoice-parser.service';
import { Inject, Optional } from '@nestjs/common';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import {
  courierSettlementDrizzleRead,
  courierSettlementDrizzleWrite,
} from './courier-settlement-drizzle.repository';


/** Canonical fields an operator may map a source column onto. */
export const MAPPABLE_FIELDS = [
  'consignmentId',
  'displayId',
  'trackingCode',
  'orderId',
  'collected',
  'charges',
  'net',
  'collectable',
] as const;
export type MappableField = (typeof MAPPABLE_FIELDS)[number];

const FIELD_LABELS: Record<string, string> = {
  consignmentId: 'Consignment / tracking ID',
  displayId: 'Order number',
  trackingCode: 'Tracking code',
  orderId: 'Order ID',
  collected: 'Collected amount (gross COD)',
  charges: 'Courier charges',
  net: 'Net settlement (payout)',
  collectable: 'Collectable amount',
};

export interface MappingDto {
  courier: string;
  sourceHeader: string;
  field: string;
  /** explicit "always use this mapping" ⇒ active immediately (audited) */
  alwaysUse?: boolean;
  reason?: string;
  /** optional invoice the mapping was authored from (audit trail) */
  invoiceId?: string;
}

@Injectable()
export class CourierSettlementMappingService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly activity: CourierSettlementActivityService,
    @Optional() @Inject(DATABASE_SERVICE) private database?: DatabaseService,
    @Optional() @Inject(CLOSURE_FLAGS) private flags?: ClosureFlagsService,
  ) {}

  async list(courier?: string) {
    const drizzle = courierSettlementDrizzleRead(this.database, this.flags);
    const aliases = (await drizzle.repository.listAliases(drizzle.tenantId, courier));
    const conflicts = this.findConflicts(aliases);
    return {
      data: aliases.map((a) => ({
        ...a,
        confidence: Number(a.confidence),
        fieldLabel: FIELD_LABELS[a.field] ?? a.field,
        conflict: conflicts.has(a.id),
      })),
      fields: MAPPABLE_FIELDS.map((f) => ({ field: f, label: FIELD_LABELS[f] })),
      total: aliases.length,
    };
  }

  /** Candidate mapping (active=false) unless `alwaysUse` explicitly declares it. */
  async propose(dto: MappingDto, actor?: string | null) {
    this.validate(dto);
    // Packet19-D 'courier-settlement.writes' (flag OFF).
    const drizzle = courierSettlementDrizzleWrite(this.database, this.flags);
    {
      const saved = await drizzle.repository.proposeAlias(drizzle.tenantId, {
        courier: dto.courier,
        sourceHeader: dto.sourceHeader,
        normalizedHeader: normalizeHeader(dto.sourceHeader),
        field: dto.field,
        fieldLabel: FIELD_LABELS[dto.field],
        alwaysUse: dto.alwaysUse,
        actor,
      });
      await this.audit(dto, actor, saved.created ? 'created' : 'updated', saved.row.active);
      return { ...saved.row, confidence: Number(saved.row.confidence) };
    }
  }

  /** Explicit confirmation: this column IS this field for this courier. */
  async activate(id: string, dto: { reason?: string; invoiceId?: string }, actor?: string | null) {
    const drizzle = courierSettlementDrizzleWrite(this.database, this.flags);
    {
      const { alias, updated } = await drizzle.repository.activateAlias(
        drizzle.tenantId, id,
      );
      if (dto.invoiceId) {
        await this.activity.record({
          invoiceId: dto.invoiceId,
          action: 'MAPPED',
          actor: actor ?? null,
          detail: {
            courier: alias.courier,
            sourceHeader: alias.sourceHeader,
            field: alias.field,
            reason: dto.reason ?? null,
            before: { active: alias.active },
            after: { active: true },
          },
          dedupeKey: `map:${alias.sourceHeader}:${alias.field}`,
        });
      }
      return { ...updated, confidence: Number(updated.confidence) };
    }
  }

  async deactivate(id: string, dto: { reason?: string; invoiceId?: string }, actor?: string | null) {
    const drizzle = courierSettlementDrizzleWrite(this.database, this.flags);
    {
      const { alias, updated } = await drizzle.repository.deactivateAlias(
        drizzle.tenantId, id,
      );
      if (dto.invoiceId) {
        await this.activity.record({
          invoiceId: dto.invoiceId,
          action: 'MAPPED',
          actor: actor ?? null,
          detail: {
            courier: alias.courier,
            sourceHeader: alias.sourceHeader,
            field: alias.field,
            reason: dto.reason ?? null,
            before: { active: alias.active },
            after: { active: false },
          },
          dedupeKey: `unmap:${alias.sourceHeader}:${alias.field}:${Date.now()}`,
        });
      }
      return { ...updated, confidence: Number(updated.confidence) };
    }
  }

  /** Active aliases replayed into the parser for a given provider. */
  async activeFor(courier: string): Promise<ParseAlias[]> {
    const drizzle = courierSettlementDrizzleWrite(this.database, this.flags);
    {
      return drizzle.repository.activeAliases(drizzle.tenantId, courier);
    }
  }

  private validate(dto: MappingDto) {
    if (!dto.courier) throw new BadRequestException('courier is required');
    if (!dto.sourceHeader?.trim()) throw new BadRequestException('sourceHeader is required');
    if (!(MAPPABLE_FIELDS as readonly string[]).includes(dto.field)) {
      throw new BadRequestException(
        `field must be one of: ${MAPPABLE_FIELDS.join(', ')}`,
      );
    }
    try {
      getDescriptor(dto.courier as never);
    } catch {
      throw new BadRequestException(
        `Unsupported courier "${dto.courier}". Supported: pathao, steadfast, redx, carrybee.`,
      );
    }
    // The descriptor must actually have a slot for this field, otherwise the
    // mapping could never be applied (fail loudly instead of silently ignoring).
    const desc = getDescriptor(dto.courier as never);
    const hasSlot =
      desc.columns.some(
        (c) =>
          c.field === dto.field ||
          (dto.field === 'consignmentId' && c.kind === 'consignment') ||
          (dto.field === 'displayId' && c.kind === 'order') ||
          (dto.field === 'trackingCode' && c.kind === 'tracking') ||
          (dto.field === 'orderId' && c.kind === 'order'),
      ) ||
      (dto.field === 'collected' && !!desc.collectedHeader) ||
      (dto.field === 'net' && !!desc.netHeader) ||
      (dto.field === 'charges' && !!desc.chargesHeader) ||
      (dto.field === 'collectable' && !!desc.collectableHeader);
    if (!hasSlot) {
      throw new BadRequestException(
        `${desc.provider} has no ${FIELD_LABELS[dto.field]} slot — this column cannot be mapped.`,
      );
    }
  }

  /**
   * A conflict is two ACTIVE columns claiming the same field for the same
   * courier — a candidate next to an active one is normal (it is simply not
   * activatable while the rival is live, which `activate()` refuses anyway).
   */
  private findConflicts(aliases: {
    id: string;
    courier: string;
    field: string;
    active: boolean;
  }[]): Set<string> {
    const conflicts = new Set<string>();
    const byKey = new Map<string, { id: string; active: boolean }[]>();
    for (const a of aliases) {
      const key = `${a.courier}:${a.field}`;
      byKey.set(key, [...(byKey.get(key) ?? []), { id: a.id, active: a.active }]);
    }
    for (const entries of byKey.values()) {
      const actives = entries.filter((e) => e.active);
      if (actives.length > 1) actives.forEach((e) => conflicts.add(e.id));
    }
    return conflicts;
  }

  private async audit(
    dto: MappingDto,
    actor: string | null | undefined,
    change: 'created' | 'updated',
    active: boolean,
  ) {
    if (!dto.invoiceId) return;
    await this.activity.record({
      invoiceId: dto.invoiceId,
      action: 'MAPPED',
      actor: actor ?? null,
      detail: {
        change,
        courier: dto.courier,
        sourceHeader: dto.sourceHeader,
        field: dto.field,
        reason: dto.reason ?? null,
        after: { active },
      },
      dedupeKey: `map:${dto.sourceHeader}:${dto.field}:${change}`,
    });
  }
}

function normalizeHeader(header: string): string {
  return header.trim().toLowerCase().replace(/\s+/g, '_');
}
