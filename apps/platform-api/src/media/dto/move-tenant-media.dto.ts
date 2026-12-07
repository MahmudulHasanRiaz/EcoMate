import { IsString, MaxLength } from 'class-validator';

export class MoveTenantMediaDto {
  /** '' = library root. Validated by the tenant library's normalizeFolder. */
  @IsString()
  @MaxLength(200)
  folder!: string;
}
