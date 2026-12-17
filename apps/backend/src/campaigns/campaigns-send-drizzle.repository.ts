import { BadRequestException, NotFoundException } from '@nestjs/common';
import type { DatabaseService } from '../database/database.service';

/**
 * Packet29-E — campaigns send exactly-once owning closure
 * (proposed key 'campaigns.send-claim', flag OFF; registry + env
 * companions coordinator-owned, NOT edited here).
 *
 * Converted legs (7 Prisma sites; email-queue enqueue stays
 * OUTSIDE any tx): sendCampaign prismaFindOne + prismaFindTemplate
 * + status='sending' update as ONE claim tx, failure-revert and
 * final 'sent' updates as conditional finalize txs; sendTest
 * prismaFindOne + prismaFindTemplate as one read tx.
 *
 * Exactly-once hardening (pinned divergence, flag-ON only):
 * Prisma read-then-unconditional-update lets two concurrent
 * sendCampaign calls both pass the draft/scheduled check and
 * both enqueue every recipient (double send). Here the claim
 * tx locks the campaign row FOR UPDATE, runs the service's pure
 * prepare() validation (status/recipients/content, identical
 * messages/precedence) inside the tx, then flips status with a
 * conditional UPDATE ... WHERE status IN ('draft','scheduled'):
 * exactly one caller claims; the loser gets the identical
 * BadRequest. Finalize only transitions out of 'sending'
 * (a row moved by another actor is never overwritten).
 * No money column on EmailCampaign/EmailTemplate.
 *
 * SQL-first: parameterized pure SQL, tenant_id = $1 explicit +
 * withTenant RLS GUC (Prisma legs relied on RLS alone).
 * TIMESTAMP(3) AT TIME ZONE 'UTC', enum ::text out.
 */

const READ_OPTIONS = { accessMode: 'read-only', operationClass: 'read' } as const;
const WRITE_OPTIONS = { accessMode: 'read-write', operationClass: 'write' } as const;
const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;
type Row = Record<string, unknown>;

export interface SendCampaignRow {
  tenantId: string; id: string; name: string; subject: string;
  templateId: string | null; content: string | null;
  recipients: unknown; segmentFilter: unknown;
  scheduledAt: Date | null; sentAt: Date | null; status: string;
  totalSent: number; totalFailed: number; createdBy: string | null;
  createdAt: Date; updatedAt: Date;
}
export interface SendTemplateRow { id: string; subject: string; body: string }

const CAMPAIGN_COLS = `tenant_id AS "tenantId", id, name, subject, "templateId", content,
  recipients, "segmentFilter",
  ("scheduledAt" AT TIME ZONE 'UTC') AS "scheduledAt",
  ("sentAt" AT TIME ZONE 'UTC') AS "sentAt",
  status::text AS status, "totalSent", "totalFailed", "createdBy",
  ("createdAt" AT TIME ZONE 'UTC') AS "createdAt",
  ("updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`;

function toDate(v: unknown): Date { return v instanceof Date ? v : new Date(v as string); }
function mapCampaign(r: Row): SendCampaignRow {
  return {
    tenantId: r.tenantId as string, id: r.id as string, name: r.name as string,
    subject: r.subject as string, templateId: (r.templateId as string) ?? null,
    content: (r.content as string) ?? null, recipients: r.recipients,
    segmentFilter: r.segmentFilter,
    scheduledAt: r.scheduledAt ? toDate(r.scheduledAt) : null,
    sentAt: r.sentAt ? toDate(r.sentAt) : null, status: r.status as string,
    totalSent: r.totalSent as number, totalFailed: r.totalFailed as number,
    createdBy: (r.createdBy as string) ?? null,
    createdAt: toDate(r.createdAt), updatedAt: toDate(r.updatedAt),
  };
}

export class CampaignsSendDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /**
   * Claim tx: campaign FOR UPDATE + template read + prepare()
   * (pure validation/render inputs) + conditional status flip.
   */
  async claimForSend<T>(
    tenantId: string, id: string,
    prepare: (campaign: SendCampaignRow, template: SendTemplateRow | null) => T,
  ): Promise<T> {
    return this.database.withTenant(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT ${CAMPAIGN_COLS} FROM "EmailCampaign" WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
        [tenantId, id],
      );
      if (!rows.length) throw new NotFoundException('Campaign not found');
      const campaign = mapCampaign(rows[0]);
      let template: SendTemplateRow | null = null;
      if (campaign.templateId) {
        const t = await tx.query(
          `SELECT id, subject, body FROM "EmailTemplate" WHERE tenant_id = $1 AND id = $2`,
          [tenantId, campaign.templateId],
        );
        if (!t.length) throw new NotFoundException('Template not found');
        template = t[0] as unknown as SendTemplateRow;
      }
      const prepared = prepare(campaign, template);
      const claimed = await tx.query(
        `UPDATE "EmailCampaign" SET status = 'sending'::"CampaignStatus", "updatedAt" = ${NOW_UTC}
         WHERE tenant_id = $1 AND id = $2 AND status IN ('draft'::"CampaignStatus", 'scheduled'::"CampaignStatus")
         RETURNING id`,
        [tenantId, id],
      );
      if (!claimed.length) {
        throw new BadRequestException('Campaign must be draft or scheduled to send');
      }
      return prepared;
    }, WRITE_OPTIONS);
  }

  /** sendTest content read (2 sites, one read tx). */
  async sendTestContent(
    tenantId: string, id: string,
  ): Promise<{ campaign: SendCampaignRow; template: SendTemplateRow | null }> {
    return this.database.withTenant(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT ${CAMPAIGN_COLS} FROM "EmailCampaign" WHERE tenant_id = $1 AND id = $2`,
        [tenantId, id],
      );
      if (!rows.length) throw new NotFoundException('Campaign not found');
      const campaign = mapCampaign(rows[0]);
      let template: SendTemplateRow | null = null;
      if (campaign.templateId) {
        const t = await tx.query(
          `SELECT id, subject, body FROM "EmailTemplate" WHERE tenant_id = $1 AND id = $2`,
          [tenantId, campaign.templateId],
        );
        if (!t.length) throw new NotFoundException('Template not found');
        template = t[0] as unknown as SendTemplateRow;
      }
      return { campaign, template };
    }, READ_OPTIONS);
  }

  /** Finalize out of 'sending' only; null = row moved elsewhere. */
  async finalizeSend(
    tenantId: string, id: string,
    input: { status: 'sent' | 'draft'; totalSent: number; totalFailed: number },
  ): Promise<SendCampaignRow | null> {
    return this.database.withTenant(tenantId, async (tx) => {
      const rows = await tx.query(
        `UPDATE "EmailCampaign"
         SET status = $3::"CampaignStatus", "totalSent" = $4, "totalFailed" = $5,
             "sentAt" = CASE WHEN $3 = 'sent' THEN ${NOW_UTC} ELSE "sentAt" END,
             "updatedAt" = ${NOW_UTC}
         WHERE tenant_id = $1 AND id = $2 AND status = 'sending'::"CampaignStatus"
         RETURNING ${CAMPAIGN_COLS}`,
        [tenantId, id, input.status, input.totalSent, input.totalFailed],
      );
      return rows.length ? mapCampaign(rows[0]) : null;
    }, WRITE_OPTIONS);
  }
}
