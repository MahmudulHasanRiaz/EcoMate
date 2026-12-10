import {
  IsString,
  IsOptional,
  IsArray,
  IsObject,
  IsIn,
  MaxLength,
  ArrayMaxSize,
} from 'class-validator';
import {
  COMBO_IDS_MAX,
  CUSTOM_CSS_MAX_BYTES,
  CUSTOM_HTML_MAX_BYTES,
  CUSTOM_JS_MAX_BYTES,
  PRODUCT_IDS_MAX,
} from '../custom-code-validation';

/**
 * Length/count caps here are the coarse DTO layer; the authoritative
 * byte-size caps (customHtml/customCss/customJs/sections/trackingJson) live in
 * custom-code-validation.ts and run in the service on every save.
 * Char caps equal the byte caps: chars <= bytes, so nothing the DTO
 * accepts can be rejected for length alone, and vice versa the
 * service still rejects multi-byte payloads over the byte cap.
 */

export class CreateLandingPageDto {
  @IsString()
  @MaxLength(200)
  title!: string;

  @IsString()
  @MaxLength(100)
  slug!: string;

  @IsOptional()
  @IsIn(['template', 'custom'])
  pageType?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  templateId?: string | null;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200)
  sections?: any[] | null;

  @IsOptional()
  @IsString()
  @MaxLength(CUSTOM_HTML_MAX_BYTES)
  customHtml?: string;

  @IsOptional()
  @IsString()
  @MaxLength(CUSTOM_CSS_MAX_BYTES)
  customCss?: string;

  @IsOptional()
  @IsString()
  @MaxLength(CUSTOM_JS_MAX_BYTES)
  customJs?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(PRODUCT_IDS_MAX)
  @IsString({ each: true })
  productIds?: string[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(COMBO_IDS_MAX)
  @IsString({ each: true })
  comboIds?: string[];

  @IsOptional()
  @IsObject()
  trackingJson?: Record<string, any>;
}

export class UpdateLandingPageDto {
  @IsOptional()
  @IsString()
  @MaxLength(200)
  title?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  slug?: string;

  @IsOptional()
  @IsIn(['template', 'custom'])
  pageType?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  templateId?: string | null;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200)
  sections?: any[] | null;

  @IsOptional()
  @IsString()
  @MaxLength(CUSTOM_HTML_MAX_BYTES)
  customHtml?: string;

  @IsOptional()
  @IsString()
  @MaxLength(CUSTOM_CSS_MAX_BYTES)
  customCss?: string;

  @IsOptional()
  @IsString()
  @MaxLength(CUSTOM_JS_MAX_BYTES)
  customJs?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(PRODUCT_IDS_MAX)
  @IsString({ each: true })
  productIds?: string[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(COMBO_IDS_MAX)
  @IsString({ each: true })
  comboIds?: string[];

  @IsOptional()
  @IsObject()
  trackingJson?: Record<string, any>;
}
