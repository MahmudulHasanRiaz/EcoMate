import {
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  MinLength,
} from 'class-validator';

/** Dhaka calendar day key, e.g. '2026-12-08'. */
export const DAY_KEY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Service-to-service analytics-rollup query. `tenantId` and `slug` are
 * resolved by the platform operator from its own records; the tenant
 * runtime never trusts a bare header here (same pattern as
 * InternalMediaQueryDto). `fromDay`/`toDay` optionally bound the range;
 * omitted means full history (earliest order day → today, Dhaka).
 */
export class InternalRollupQueryDto {
  @IsUUID()
  tenantId!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(80)
  slug!: string;

  @IsOptional()
  @Matches(DAY_KEY_PATTERN, { message: 'fromDay must be YYYY-MM-DD' })
  fromDay?: string;

  @IsOptional()
  @Matches(DAY_KEY_PATTERN, { message: 'toDay must be YYYY-MM-DD' })
  toDay?: string;
}

/** Optional backfill range override; omitted = full history. */
export class InternalRollupBackfillDto {
  @IsOptional()
  @Matches(DAY_KEY_PATTERN, { message: 'fromDay must be YYYY-MM-DD' })
  fromDay?: string;

  @IsOptional()
  @Matches(DAY_KEY_PATTERN, { message: 'toDay must be YYYY-MM-DD' })
  toDay?: string;
}
