import {
  Inject,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import {
  CLOSURE_FLAGS,
  type ClosureFlagsService,
  type ClosureKey,
} from '../database/flags';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';
import {
  SHADOW_COMPARE,
  shadowReadOrNull,
  type ShadowCompareService,
} from '../database/shadow';
import { StoreLocationsDrizzleRepository } from './store-locations-drizzle.repository';
import {
  CreateStoreLocationDto,
  UpdateStoreLocationDto,
} from './dto/store-location.dto';

@Injectable()
export class StoreLocationsService {
  private readonly drizzleReads?: StoreLocationsDrizzleRepository;

  /** Optional DI like tags: unwired = Prisma (fail-to-Prisma), lazy pool. */
  constructor(
    private readonly prisma: PrismaService,
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
    @Optional()
    @Inject(SHADOW_COMPARE)
    private shadow?: ShadowCompareService,
  ) {
    this.drizzleReads = database
      ? new StoreLocationsDrizzleRepository(database)
      : undefined;
  }

  /**
   * Dual-path selection (tags pattern): only 'store-locations.reads'
   * via DRIZZLE_CLOSURES / DRIZZLE_CLOSURE_STORE_LOCATIONS_READS
   * (+cohort), gated by DRIZZLE_DATABASE_ENABLED master. Else Prisma.
   * Cohort uses context tenant when present; requireTenantId() only
   * once Drizzle selected. Enabled-but-unwired throws; Drizzle errors
   * surface. Writes: 'store-locations.writes' (drizzleWrite below).
   * Registry/env land in integration
   * packet (not edited here); defaults off.
   * @Public caveat: public reads rely on tenant-context middleware
   * (domain resolution, as brands/cms-pages); flag-on + no context
   * throws Forbidden instead of Prisma/RLS empty result.
   */
  private drizzleRead(): {
    repository: StoreLocationsDrizzleRepository;
    tenantId: string;
  } | null {
    const tenantId = getTenantContext()?.tenantId;
    if (!this.flags?.isClosureEnabled('store-locations.reads', tenantId)) {
      return null;
    }
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "store-locations.reads" is enabled but DatabaseService ' +
          'is not wired into StoreLocationsModule; refusing to silently ' +
          'fall back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  /**
   * Dual-path write selection (packet17-E, designations pattern):
   * 'store-locations.writes' via DRIZZLE_CLOSURES / cohort, gated by
   * DRIZZLE_DATABASE_ENABLED. Default off = Prisma; rollback is
   * flipping the flag off. Registry entry + env companions land in
   * the packet17 integration packet (not touched here; the
   * ClosureKey cast goes away then) — until registered, production
   * warns + fails to Prisma and dev/test throw on the unknown key.
   * Flags-unwired short-circuits before tenant context is touched.
   */
  private drizzleWrite(): {
    repository: StoreLocationsDrizzleRepository;
    tenantId: string;
  } | null {
    if (!this.flags) return null;
    const tenantId = getTenantContext()?.tenantId;
    if (
      !this.flags.isClosureEnabled(
        'store-locations.writes' as ClosureKey,
        tenantId,
      )
    ) {
      return null;
    }
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "store-locations.writes" is enabled but DatabaseService ' +
          'is not wired into StoreLocationsModule; refusing to silently ' +
          'fall back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  /** Public storefront list: active locations only, in admin sort order. */
  async findAllPublic() {
    const drizzle = this.drizzleRead();
    if (drizzle) return drizzle.repository.findAllPublic(drizzle.tenantId);
    // Packet43-G shadow dual-read (store-locations.reads), OFF default.
    const prismaRead = () =>
      this.prisma.storeLocation.findMany({
        where: { isActive: true },
        orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
      });
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    return (
      shadowReadOrNull(
        this.shadow,
        'store-locations.reads',
        tenantId,
        prismaRead,
        repo && tenantId ? () => repo.findAllPublic(tenantId) : null,
      ) ?? prismaRead()
    );
  }

  /** Public single location: inactive locations behave as not found. */
  async findOnePublic(id: string) {
    const drizzle = this.drizzleRead();
    const prismaRead = () =>
      this.prisma.storeLocation.findFirst({ where: { id, isActive: true } });
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    const location = drizzle
      ? await drizzle.repository.findOnePublic(drizzle.tenantId, id)
      : await (shadowReadOrNull(
          this.shadow,
          'store-locations.reads',
          tenantId,
          prismaRead,
          repo && tenantId ? () => repo.findOnePublic(tenantId, id) : null,
        ) ?? prismaRead());
    if (!location) throw new NotFoundException('Store location not found');
    return location;
  }

  /** Admin list: every location, including inactive ones. */
  async findAllAdmin() {
    const drizzle = this.drizzleRead();
    if (drizzle) return drizzle.repository.findAllAdmin(drizzle.tenantId);
    // Packet43-G shadow dual-read (store-locations.reads), OFF default.
    const prismaRead = () =>
      this.prisma.storeLocation.findMany({
        orderBy: [{ sortOrder: 'asc' }, { createdAt: 'desc' }],
      });
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    return (
      shadowReadOrNull(
        this.shadow,
        'store-locations.reads',
        tenantId,
        prismaRead,
        repo && tenantId ? () => repo.findAllAdmin(tenantId) : null,
      ) ?? prismaRead()
    );
  }

  /** Admin single location, regardless of isActive. */
  async findOneAdmin(id: string) {
    const drizzle = this.drizzleRead();
    const prismaRead = () =>
      this.prisma.storeLocation.findFirst({ where: { id } });
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    const location = drizzle
      ? await drizzle.repository.findOneAdmin(drizzle.tenantId, id)
      : await (shadowReadOrNull(
          this.shadow,
          'store-locations.reads',
          tenantId,
          prismaRead,
          repo && tenantId ? () => repo.findOneAdmin(tenantId, id) : null,
        ) ?? prismaRead());
    if (!location) throw new NotFoundException('Store location not found');
    return location;
  }

  async create(dto: CreateStoreLocationDto) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      return drizzle.repository.create(drizzle.tenantId, this.toData(dto));
    }
    return this.prisma.storeLocation.create({
      data: this.toData(dto),
    });
  }

  async update(id: string, dto: UpdateStoreLocationDto) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      try {
        return await drizzle.repository.update(
          drizzle.tenantId,
          id,
          this.toData(dto),
        );
      } catch (err) {
        if ((err as { code?: string } | null)?.code === 'P2025') {
          throw new NotFoundException('Store location not found');
        }
        throw err;
      }
    }
    const existing = await this.prisma.storeLocation.findFirst({
      where: { id },
    });
    if (!existing) throw new NotFoundException('Store location not found');
    return this.prisma.storeLocation.update({
      where: { id },
      data: this.toData(dto),
    });
  }

  /**
   * HARD delete. Precedent in this codebase: cms-pages and brands both
   * hard-delete (`prisma.delete`). Safe here: no other model references a
   * StoreLocation, so there is nothing to orphan — unlike orders/products,
   * which soft-delete because of their history. Returns the same
   * `{ message }` shape as the CMS delete.
   */
  async remove(id: string) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      try {
        await drizzle.repository.remove(drizzle.tenantId, id);
      } catch (err) {
        if ((err as { code?: string } | null)?.code === 'P2025') {
          throw new NotFoundException('Store location not found');
        }
        throw err;
      }
      return { message: 'Store location deleted' };
    }
    const existing = await this.prisma.storeLocation.findFirst({
      where: { id },
    });
    if (!existing) throw new NotFoundException('Store location not found');
    await this.prisma.storeLocation.delete({ where: { id } });
    return { message: 'Store location deleted' };
  }

  /**
   * Normalises DTO input for Prisma: blank strings become null (so the
   * admin can clear an optional field), socials drop rows with a blank
   * platform or URL, and openingDate becomes a Date.
   */
  private toData(dto: CreateStoreLocationDto | UpdateStoreLocationDto) {
    const data: Record<string, unknown> = {};
    const blankToNull = (v: unknown) =>
      v === undefined ? undefined : v === '' || v === null ? null : v;
    for (const key of [
      'name',
      'type',
      'address',
      'city',
      'district',
      'phone',
      'email',
      'hours',
      'mapUrl',
      'photo',
    ] as const) {
      const value = (dto as Record<string, unknown>)[key];
      if (value !== undefined) data[key] = blankToNull(value);
    }
    if (dto.socials !== undefined) {
      data.socials =
        dto.socials.filter((s) => s.platform?.trim() && s.url?.trim()) ?? [];
    }
    if (dto.comingSoon !== undefined) data.comingSoon = dto.comingSoon;
    if (dto.isActive !== undefined) data.isActive = dto.isActive;
    if (dto.sortOrder !== undefined) data.sortOrder = dto.sortOrder;
    if (dto.openingDate !== undefined) {
      data.openingDate = dto.openingDate ? new Date(dto.openingDate) : null;
    }
    return data as any;
  }
}
