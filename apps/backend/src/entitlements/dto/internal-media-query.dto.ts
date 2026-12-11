import { Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

/**
 * Service-to-service tenant-media query. `tenantId` and `slug` are
 * resolved by the platform control plane from its own records; the
 * tenant runtime never trusts a bare header here (same pattern as
 * InternalUsageQueryDto).
 */
export class InternalMediaQueryDto {
  @IsUUID()
  tenantId!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(80)
  slug!: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  q?: string;

  @IsOptional()
  @IsIn(['image', 'video', 'other'])
  type?: string;

  @IsOptional()
  @IsIn(['products', 'branding', 'inbox', 'general'])
  category?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  folder?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  perPage?: number;
}
