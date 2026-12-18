import {
  Inject,
  Injectable,
  NotFoundException,
  ConflictException,
  ForbiddenException,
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
import {
  SHADOW_COMPARE,
  shadowReadOrNull,
  type ShadowCompareService,
} from '../database/shadow';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';
import { AccessPresetsDrizzleRepository } from './access-presets-drizzle.repository';
import { PermissionsService } from '../permissions/permissions.service';
import { CreateAccessPresetDto } from './dto/create-access-preset.dto';
import { UpdateAccessPresetDto } from './dto/update-access-preset.dto';

@Injectable()
export class AccessPresetsService {
  private readonly drizzleReads?: AccessPresetsDrizzleRepository;

  /**
   * DatabaseService and ClosureFlagsService are optional so existing
   * tests and any boot without those modules keep working on the
   * Prisma path (fail-to-Prisma). AccessPresetsModule imports both;
   * construction never connects (lazy pool), so flag-off boot is
   * unchanged.
   */
  constructor(
    private prisma: PrismaService,
    private permissionsService: PermissionsService,
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
    @Optional()
    @Inject(SHADOW_COMPARE)
    private shadow?: ShadowCompareService,
  ) {
    this.drizzleReads = database
      ? new AccessPresetsDrizzleRepository(database)
      : undefined;
  }

  /**
   * Dual-path read selection (packet5, coupons pattern): the
   * closure-flag system is the only enable path —
   * 'access-presets.reads' via DRIZZLE_CLOSURES /
   * DRIZZLE_CLOSURE_ACCESS_PRESETS_READS (+ optional tenant cohort),
   * gated by the DRIZZLE_DATABASE_ENABLED master switch. Anything
   * else — flags unwired, default off, master off, cohort mismatch —
   * is the Prisma path. Rollback is flipping the closure flag off.
   *
   * Writes have their own closure ('access-presets.writes',
   * drizzleWrite below). See repository header.
   *
   * The cohort check uses the tenant from request context when one
   * is present (cohort configured + no tenant = off, per closure-flag
   * semantics); requireTenantId() runs only once Drizzle is selected,
   * for the query itself, so the Prisma path never gains a tenant-
   * context requirement it did not have. Enabled but no
   * DatabaseService wired is a misconfiguration and throws — silently
   * serving Prisma would mask it, and a Drizzle error likewise
   * surfaces instead of falling back.
   *
   * 'access-presets.reads' is registered in
   * closure-flags.registry.ts with env companions (packet5
   * integration); defaults off.
   */
  private drizzleRead(): {
    repository: AccessPresetsDrizzleRepository;
    tenantId: string;
  } | null {
    const tenantId = getTenantContext()?.tenantId;
    if (!this.flags?.isClosureEnabled('access-presets.reads', tenantId)) {
      return null;
    }
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "access-presets.reads" is enabled but DatabaseService ' +
          'is not wired into AccessPresetsModule; refusing to silently ' +
          'fall back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  /**
   * Dual-path write selection (packet17-E, designations pattern):
   * 'access-presets.writes' via DRIZZLE_CLOSURES / cohort, gated by
   * DRIZZLE_DATABASE_ENABLED. Default off = Prisma; rollback is
   * flipping the flag off. Registry entry + env companions land in
   * the packet17 integration packet (not touched here; the
   * ClosureKey cast goes away then) — until registered, production
   * warns + fails to Prisma and dev/test throw on the unknown key.
   * Flags-unwired short-circuits before tenant context is touched.
   */
  private drizzleWrite(): {
    repository: AccessPresetsDrizzleRepository;
    tenantId: string;
  } | null {
    if (!this.flags) return null;
    const tenantId = getTenantContext()?.tenantId;
    if (
      !this.flags.isClosureEnabled(
        'access-presets.writes' as ClosureKey,
        tenantId,
      )
    ) {
      return null;
    }
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "access-presets.writes" is enabled but DatabaseService ' +
          'is not wired into AccessPresetsModule; refusing to silently ' +
          'fall back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  async findAll(page = 1, perPage = 20, search?: string) {
    perPage = Math.min(100, Math.max(1, Math.floor(perPage) || 20));
    const drizzle = this.drizzleRead();
    if (drizzle) {
      return drizzle.repository.findAll(
        drizzle.tenantId,
        page,
        perPage,
        search,
      );
    }
    const where = search
      ? {
          OR: [
            { name: { contains: search, mode: 'insensitive' as const } },
            {
              description: { contains: search, mode: 'insensitive' as const },
            },
          ],
        }
      : {};

    // Packet45-G shadow dual-read (access-presets.reads), OFF
    // default; preset writes are never shadowed/dual-executed.
    const prismaRead = async () => {
      const [data, total] = await Promise.all([
        this.prisma.accessPreset.findMany({
          where,
          skip: (page - 1) * perPage,
          take: perPage,
          orderBy: { createdAt: 'desc' },
        }),
        this.prisma.accessPreset.count({ where }),
      ]);
      return {
        data,
        meta: {
          total,
          page,
          perPage,
          totalPages: Math.ceil(total / perPage),
        },
      };
    };
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    return (
      shadowReadOrNull(
        this.shadow,
        'access-presets.reads',
        tenantId,
        prismaRead,
        repo && tenantId
          ? () => repo.findAll(tenantId, page, perPage, search)
          : null,
      ) ?? prismaRead()
    );
  }

  async findOne(id: string) {
    const drizzle = this.drizzleRead();
    const prismaRead = () =>
      this.prisma.accessPreset.findFirst({ where: { id } });
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    const preset = drizzle
      ? await drizzle.repository.findOne(drizzle.tenantId, id)
      : await (shadowReadOrNull(
          this.shadow,
          'access-presets.reads',
          tenantId,
          prismaRead,
          repo && tenantId ? () => repo.findOne(tenantId, id) : null,
        ) ?? prismaRead());
    if (!preset) throw new NotFoundException('Access preset not found');
    return preset;
  }

  async create(dto: CreateAccessPresetDto) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      return drizzle.repository.create(
        drizzle.tenantId,
        {
          name: dto.name,
          description: dto.description,
          permissions: dto.permissions,
        },
        () => this.permissionsService.assertKnownKeys(dto.permissions),
      );
    }
    const existing = await this.prisma.accessPreset.findFirst({
      where: { name: dto.name },
    });
    if (existing)
      throw new ConflictException('Access preset name already exists');

    // Fail loudly on unknown keys. They were previously stored verbatim and
    // then stripped by sanitizePermissions at read time, so a typo produced a
    // preset that looked granted in the editor but granted nothing at all.
    this.permissionsService.assertKnownKeys(dto.permissions);

    return this.prisma.accessPreset.create({
      data: {
        name: dto.name,
        description: dto.description,
        permissions: dto.permissions,
      },
    });
  }

  async update(id: string, dto: UpdateAccessPresetDto) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      try {
        return await drizzle.repository.update(
          drizzle.tenantId,
          id,
          { ...dto },
          () => {
            if (dto.permissions) {
              this.permissionsService.assertKnownKeys(dto.permissions);
            }
          },
        );
      } catch (err) {
        if ((err as { code?: string } | null)?.code === 'P2025') {
          throw new NotFoundException('Access preset not found');
        }
        throw err;
      }
    }
    const current = await this.findOne(id);

    if (dto.name) {
      const existing = await this.prisma.accessPreset.findFirst({
        where: { name: dto.name },
      });
      if (existing && existing.id !== id)
        throw new ConflictException('Access preset name already exists');
    }

    // System presets ship with the product and back the seeded defaults
    // (including the one assigned to newly hired employees), so they cannot be
    // renamed or emptied out from under those employees.
    if (current.isSystem && (dto.name || dto.permissions)) {
      throw new ForbiddenException(
        `"${current.name}" is a built-in preset and cannot be edited. Duplicate it to make changes.`,
      );
    }

    if (dto.permissions) {
      this.permissionsService.assertKnownKeys(dto.permissions);
    }

    return this.prisma.accessPreset.update({
      where: { id },
      data: dto,
    });
  }

  async remove(id: string) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      try {
        await drizzle.repository.remove(drizzle.tenantId, id);
      } catch (err) {
        if ((err as { code?: string } | null)?.code === 'P2025') {
          throw new NotFoundException('Access preset not found');
        }
        throw err;
      }
      return { message: 'Deleted' };
    }
    const preset = await this.findOne(id);

    if (preset.isSystem) {
      throw new ForbiddenException(
        `"${preset.name}" is a built-in preset and cannot be deleted.`,
      );
    }

    const employeeCount = await this.prisma.employee.count({
      where: { accessPresetId: id },
    });
    if (employeeCount > 0)
      throw new ConflictException('Cannot delete preset assigned to employees');

    await this.prisma.accessPreset.delete({ where: { id } });
    return { message: 'Deleted' };
  }
}
