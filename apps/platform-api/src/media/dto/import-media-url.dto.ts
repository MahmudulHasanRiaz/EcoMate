import {
  IsArray,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';

export class ImportMediaUrlDto {
  /** Public http(s) URL to download into the media library. */
  @IsString()
  @MaxLength(2048)
  url!: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  folder?: string;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  tags?: string[];

  /**
   * Optional exact-MIME restriction from the picker field that opened
   * the import (e.g. branding logo types). Enforced server-side so a
   * URL import cannot land a type the field would never accept.
   */
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  mimes?: string[];
}
