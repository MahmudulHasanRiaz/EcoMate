import { Controller, Get, Query, Res } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { Public } from '../common/decorators/public.decorator';
import { SkipSubscription } from '../tenancy/skip-subscription.decorator';
import { SkipTenant } from '../tenancy/skip-tenant.decorator';
import { StorageService } from '../storage/storage.service';

/**
 * Signed-only file delivery (Slice 2).
 *
 * GET /api/files?key=<storage key>[&exp=<unix>&sig=<hmac>]
 *
 * This is the ONLY public route that serves stored media bytes:
 * - R2/MinIO (private bucket): 302 to a fresh SigV4 presigned URL.
 * - local: streams the bytes with the key's content type.
 *
 * Access rules live in StorageService.resolveFileDelivery /
 * storage-keys.ts canServeMediaFile(): a valid HMAC signature serves
 * any key; platform keys are public by design; tenant media is served
 * by its unguessable capability URL; sensitive categories
 * (courier-settlement, CVs, backups) need a signature or authenticated
 * staff of the owning tenant; legacy keys need the migration window.
 * Denied and missing files are both 404 (no key-enumeration oracle).
 *
 * The route is @Public by design — the signature / capability URL IS
 * the authorization, exactly like a presigned S3 URL. The tenant
 * context (when the request carries a tenant host) is passed through
 * for the staff check; anonymous storefront requests have none and
 * rely on the capability/signature rules.
 *
 * @SkipTenant/@SkipSubscription are REQUIRED alongside @Public:
 * provider media fetches (Meta fetching a staff-sent inbox image)
 * hit the central api host, which resolves to NO tenant, so the
 * global TenantGuard rejected them 403 TENANT_CONTEXT_REQUIRED
 * before this controller ever ran (live 2026-12-16: 5 anonymous
 * GET /api/files 403 in 4-11ms, authenticated tenant-host fetches
 * 200). Delivery authorization stays in canServeMediaFile() —
 * sensitive categories still deny anonymous requests (404, no
 * enumeration oracle).
 */
@Controller('files')
export class MediaFileController {
  constructor(private readonly storage: StorageService) {}

  @Public()
  @SkipTenant()
  @SkipSubscription()
  @Get()
  async serve(
    @Query('key') key: string | undefined,
    @Query('exp') exp: string | undefined,
    @Query('sig') sig: string | undefined,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const result = await this.storage.resolveFileDelivery({
      key,
      exp,
      sig,
    });
    if (result.kind === 'redirect') {
      reply.header('Cache-Control', 'private, no-store');
      reply.redirect(result.redirectUrl, 302);
      return;
    }
    reply
      .header('Content-Type', result.contentType)
      .header('Content-Security-Policy', 'sandbox')
      .header('X-Content-Type-Options', 'nosniff')
      .header('Cross-Origin-Resource-Policy', 'cross-origin')
      .header('Cache-Control', 'private, max-age=900');
    await reply.send(result.stream);
  }
}
