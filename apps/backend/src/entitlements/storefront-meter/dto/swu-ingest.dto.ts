import { Matches, IsObject, IsOptional, IsUUID } from 'class-validator';

/**
 * POST /internal/swu-ingest body — the storefront proxy's batched
 * render counts (pricing 2A). `counters` keys are whitelisted by
 * StorefrontMeterService.recordBatch; an unknown key is dropped, never
 * persisted. `date` is the Dhaka day the counts belong to; it must not
 * be in the future (a future-dated count would pollute the wrong day).
 */
export class SwuIngestDto {
  @IsUUID()
  tenantId!: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  date?: string;

  @IsObject()
  counters!: Record<string, unknown>;
}
