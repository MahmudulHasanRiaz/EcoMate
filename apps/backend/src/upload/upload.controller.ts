import {
  Controller,
  Post,
  BadRequestException,
  Body,
  Req,
} from '@nestjs/common';

import * as fastify from 'fastify';
import { MediaService } from '../media/media.service';
import type { UploadFile } from '../storage/storage.service';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { RateLimitPolicy } from '../common/rate-limit/rate-limit-policy.decorator';
import { RequiresFeature } from '@ecomate/feature-flags';
import { Roles } from '../common/decorators/roles.decorator';
import { validateMagicBytes } from '../common/utils/file-validation';
import { RequiresLimit } from '../entitlements/requires-limit.decorator';

const MAX_BYTES = 15 * 1024 * 1024; // 15MB per file
const MAX_BULK = 20;

@Controller('upload')
@RequiresFeature('admin_media')
export class UploadController {
  constructor(private readonly media: MediaService) {}

  @Post('image')
  @RateLimitPolicy('api')
  @RequiresLimit('storage_mb', 0)
  @Roles('superadmin', 'admin', 'employee', 'cashier')
  async uploadImage(
    @Req() req: fastify.FastifyRequest,
    @CurrentUser() user: { userId: string } | null,
  ) {
    const file = await req.file();
    if (!file) throw new BadRequestException('No file uploaded');

    const filename = file.fields.filename
      ? (file.fields.filename as any).value
      : undefined;
    const alt = file.fields.alt ? (file.fields.alt as any).value : undefined;
    // Folder the file is uploaded into (tenants/<tenantId>/<folder>/…);
    // validated server-side by normalizeFolder — never trusted as a path.
    const folder = file.fields.folder
      ? (file.fields.folder as any).value
      : undefined;

    if (
      !file.mimetype?.startsWith('image/') &&
      !file.mimetype?.startsWith('video/')
    ) {
      throw new BadRequestException('Only images & videos allowed');
    }

    const buffer = await file.toBuffer();
    if (buffer.length > MAX_BYTES) {
      throw new BadRequestException('File too large');
    }
    validateMagicBytes(buffer, file.mimetype);

    const uploadFile: UploadFile = {
      buffer,
      mimetype: file.mimetype,
      size: buffer.length,
      originalname: file.filename,
    };

    return this.media.ingestFromMulter(uploadFile, {
      filename,
      alt,
      uploadedBy: user?.userId,
      folder: typeof folder === 'string' ? folder : undefined,
    });
  }

  @Post('images')
  @RequiresLimit('storage_mb', 0)
  @RateLimitPolicy('api')
  @Roles('superadmin', 'admin', 'employee', 'cashier')
  async uploadImages(
    @Req() req: fastify.FastifyRequest,
    @CurrentUser() user: { userId: string } | null,
  ) {
    const parts = req.files();
    const results: Array<{
      ok: boolean;
      id?: string;
      url?: string;
      filename?: string;
      size?: number;
      mimeType?: string;
      error?: string;
      originalname: string;
    }> = [];

    // Folder the files are uploaded into. Multipart fields arrive in
    // order, so the client appends `folder` before the files.
    let folder: string | undefined;
    let count = 0;
    for await (const part of parts) {
      if (!part.file) {
        if (
          part.fieldname === 'folder' &&
          typeof (part as any).value === 'string'
        ) {
          folder = (part as any).value;
        }
        continue;
      }
      {
        count++;
        if (count > MAX_BULK) {
          results.push({
            ok: false,
            originalname: part.filename,
            error: 'Too many files uploaded',
          });
          continue;
        }

        try {
          if (
            !part.mimetype?.startsWith('image/') &&
            !part.mimetype?.startsWith('video/')
          ) {
            throw new BadRequestException('Only images & videos allowed');
          }

          const buffer = await part.toBuffer();
          if (buffer.length > MAX_BYTES) {
            throw new BadRequestException('File too large');
          }
          validateMagicBytes(buffer, part.mimetype);

          const uploadFile: UploadFile = {
            buffer,
            mimetype: part.mimetype,
            size: buffer.length,
            originalname: part.filename,
          };

          const out = await this.media.ingestFromMulter(uploadFile, {
            uploadedBy: user?.userId,
            folder,
          });
          results.push({ ok: true, originalname: part.filename, ...out });
        } catch (err) {
          results.push({
            ok: false,
            originalname: part.filename,
            error: (err as Error).message,
          });
        }
      }
    }

    if (!count) throw new BadRequestException('No files uploaded');
    return { data: results };
  }

  @Post('from-url')
  @RequiresLimit('storage_mb', 0)
  @RateLimitPolicy('api')
  @Roles('superadmin', 'admin', 'employee', 'cashier')
  async uploadFromUrl(
    @Body('url') url: string,
    @Body('filename') filename: string | undefined,
    @Body('alt') alt: string | undefined,
    @Body('folder') folder: string | undefined,
    @CurrentUser() user: { id: string } | null,
  ) {
    if (!url) throw new BadRequestException('url is required');
    return this.media.ingestFromUrl(url, {
      filename,
      alt,
      uploadedBy: user?.id,
      folder: typeof folder === 'string' ? folder : undefined,
    });
  }
}
