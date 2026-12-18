/**
 * Channel account profile pictures (Boss 2026-12-16): a connected
 * Facebook Page / Instagram / WhatsApp / TikTok account shows its own
 * provider profile picture as the account logo by default — including
 * accounts connected before this existed (backfill), not only new
 * connects.
 *
 * Storage (no schema change): the picture URL lives on the connection
 * metadata (`profilePictureUrl` + `profilePictureFetchedAt`) and is
 * mirrored into the linked SalesChannelEntity.logoUrl — the field the
 * Messaging accounts list already renders — only when that logo is
 * empty or still holds the previous provider picture, so a manually
 * uploaded logo is never overwritten.
 *
 * CDN picture URLs expire, so a picture older than 7 days is refreshed
 * on list; failures throttle per connection (10 min) so listing never
 * hammers the provider. Best-effort throughout: a provider error
 * leaves the letter avatar, never breaks the list.
 */
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { EncryptionService } from '../common/utils/encryption';
import { ChannelAppsClient, InboxChannelApps } from './channel-apps.client';
import { fetchChannelProfilePicture } from './providers';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import {
  CLOSURE_FLAGS,
  type ClosureFlagsService,
} from '../database/flags';
import {
  InboxThreadMutateDrizzleRepository,
  inboxThreadMutateFor,
} from './inbox-thread-mutate-drizzle.repository';

export interface ProfilePictureConnection {
  id: string;
  channel: string;
  status: string;
  externalAccountId: string | null;
  accessTokenEnc: string | null;
  salesChannelEntityId?: string | null;
  metadata?: unknown;
}

const STALE_MS = 7 * 24 * 60 * 60 * 1000;
const FAIL_THROTTLE_MS = 10 * 60 * 1000;

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
}

export function connectionProfilePicture(
  metadata: unknown,
): string | null {
  const url = asRecord(metadata)['profilePictureUrl'];
  return typeof url === 'string' && url.startsWith('http') ? url : null;
}

@Injectable()
export class ChannelProfilePictureService {
  private readonly logger = new Logger(ChannelProfilePictureService.name);
  private readonly nextAttempt = new Map<string, number>();

  private readonly drizzleThreadRepo?: InboxThreadMutateDrizzleRepository;

  constructor(
    private readonly prisma: PrismaService,
    private readonly apps: ChannelAppsClient,
    private readonly encryption: EncryptionService,
    // Packet35-C dual-path writes ('inbox.thread-mutate').
    // @Optional appended: contexts without Database/Flags
    // modules keep the Prisma path (fail-to-Prisma). The
    // connection read selecting accessTokenEnc stays Prisma
    // either way (secret class).
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
  ) {
    this.drizzleThreadRepo = database
      ? new InboxThreadMutateDrizzleRepository(database)
      : undefined;
  }

  private drizzleThreadFor(tenantId?: string) {
    if (!tenantId) return null;
    return inboxThreadMutateFor(this.drizzleThreadRepo, this.flags, tenantId);
  }

  private needsRefresh(connection: ProfilePictureConnection): boolean {
    if (
      connection.status !== 'CONNECTED' ||
      !connection.externalAccountId ||
      !connection.accessTokenEnc ||
      connection.channel === 'WEBSITE'
    ) {
      return false;
    }
    const meta = asRecord(connection.metadata);
    if (!connectionProfilePicture(meta)) return true;
    const fetchedAt = Date.parse(String(meta['profilePictureFetchedAt'] ?? ''));
    return Number.isNaN(fetchedAt) || Date.now() - fetchedAt > STALE_MS;
  }

  /**
   * Backfill/refresh pictures for the given connections (parallel,
   * throttled). Returns connectionId → picture URL for every account
   * that has one after the pass, so callers can render it in the same
   * response instead of waiting for the next list.
   */
  async backfill(
    connections: ProfilePictureConnection[],
    apps?: InboxChannelApps,
    tenantId?: string,
  ): Promise<Map<string, string>> {
    const pictures = new Map<string, string>();
    for (const c of connections) {
      const existing = connectionProfilePicture(c.metadata);
      if (existing) pictures.set(c.id, existing);
    }
    const due = connections.filter(
      (c) =>
        this.needsRefresh(c) &&
        Date.now() >= (this.nextAttempt.get(c.id) ?? 0),
    );
    if (!due.length) return pictures;
    const resolvedApps = apps ?? (await this.apps.getApps().catch(() => null));
    if (!resolvedApps) return pictures;
    await Promise.all(
      due.map(async (connection) => {
        // Claim before awaiting so concurrent lists don't double-fetch.
        this.nextAttempt.set(connection.id, Date.now() + FAIL_THROTTLE_MS);
        try {
          const token = this.encryption.decrypt(
            connection.accessTokenEnc as string,
          );
          const url = await fetchChannelProfilePicture(
            resolvedApps,
            connection.channel,
            connection.externalAccountId as string,
            token,
          );
          if (!url) return;
          const previous = connectionProfilePicture(connection.metadata);
          const fetchedAt = new Date().toISOString();
          const thread = this.drizzleThreadFor(tenantId);
          if (thread) {
            await thread.repository.stampProfilePicture(
              thread.tenantId,
              connection.id,
              url,
              fetchedAt,
            );
          } else {
            await this.prisma.inboxChannelConnection.update({
              where: { id: connection.id },
              data: {
                metadata: {
                  ...asRecord(connection.metadata),
                  profilePictureUrl: url,
                  profilePictureFetchedAt: fetchedAt,
                } as never,
              },
            });
          }
          if (connection.salesChannelEntityId) {
            await this.applyToEntity(
              connection.salesChannelEntityId,
              url,
              previous,
              tenantId,
            );
          }
          pictures.set(connection.id, url);
        } catch (error) {
          this.logger.warn(
            `Profile picture backfill failed (${connection.channel}): ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }),
    );
    return pictures;
  }

  /** Backfill every connected account of one tenant (Messaging list). */
  async backfillTenant(tenantId: string): Promise<Map<string, string>> {
    const connections = await this.prisma.inboxChannelConnection.findMany({
      where: { tenantId, status: 'CONNECTED' },
      select: {
        id: true,
        channel: true,
        status: true,
        externalAccountId: true,
        accessTokenEnc: true,
        salesChannelEntityId: true,
        metadata: true,
      },
    });
    return this.backfill(connections as ProfilePictureConnection[], undefined, tenantId);
  }

  /**
   * Mirror a provider picture into the entity logo — only when the
   * logo is empty or still the previous provider picture (a manual
   * upload always wins).
   */
  async applyToEntity(
    entityId: string,
    url: string,
    previousUrl?: string | null,
    tenantId?: string,
  ): Promise<void> {
    const thread = this.drizzleThreadFor(tenantId);
    if (thread) {
      await thread.repository.applyEntityLogo(
        thread.tenantId,
        entityId,
        url,
        previousUrl,
      );
      return;
    }
    await this.prisma.salesChannelEntity.updateMany({
      where: {
        id: entityId,
        OR: [
          { logoUrl: null },
          { logoUrl: '' },
          ...(previousUrl ? [{ logoUrl: previousUrl }] : []),
        ],
      },
      data: { logoUrl: url },
    });
  }
}
