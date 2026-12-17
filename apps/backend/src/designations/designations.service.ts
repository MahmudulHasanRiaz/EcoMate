import {
  Inject,
  Injectable,
  NotFoundException,
  ConflictException,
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
import { DesignationsDrizzleRepository } from './designations-drizzle.repository';
import { CreateDesignationDto } from './dto/create-designation.dto';
import { UpdateDesignationDto } from './dto/update-designation.dto';

@Injectable()
export class DesignationsService {
  private readonly drizzleRepo?: DesignationsDrizzleRepository;

  /**
   * DatabaseService and ClosureFlagsService are optional so existing
   * tests and any boot without those modules keep working on the
   * Prisma path (fail-to-Prisma). DesignationsModule imports both;
   * construction never connects (lazy pool), so flag-off boot is
   * unchanged.
   */
  constructor(
    private prisma: PrismaService,
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
    @Optional()
    @Inject(SHADOW_COMPARE)
    private shadow?: ShadowCompareService,
  ) {
    this.drizzleRepo = database
      ? new DesignationsDrizzleRepository(database)
      : undefined;
  }

  /**
   * Dual-path read selection (T2-prep, departments pattern): the
   * closure-flag system is the only enable path — 'designations.reads'
   * via DRIZZLE_CLOSURES / DRIZZLE_CLOSURE_DESIGNATIONS_READS
   * (+ optional tenant cohort), gated by the DRIZZLE_DATABASE_ENABLED
   * master switch. Anything else — flags unwired, default off, master
   * off, cohort mismatch — is the Prisma path. Rollback is flipping
   * the closure flag off.
   *
   * The cohort check uses the tenant from request context when one
   * is present (cohort configured + no tenant = off, per closure-flag
   * semantics); requireTenantId() runs only once Drizzle is selected,
   * for the query itself, so the Prisma path never gains a tenant-
   * context requirement it did not have. Enabled but no
   * DatabaseService wired is a misconfiguration and throws — silently
   * serving Prisma would mask it, and a Drizzle error likewise
   * surfaces instead of falling back. Writes have their own closure
   * ('designations.writes', drizzleWrite below); with reads on and
   * writes off, update/remove only inherit the flipped existence
   * check via findOne (they were never atomic with it on the Prisma
   * path either).
   */
  private drizzleRead(): {
    repository: DesignationsDrizzleRepository;
    tenantId: string;
  } | null {
    const tenantId = getTenantContext()?.tenantId;
    if (!this.flags?.isClosureEnabled('designations.reads', tenantId)) {
      return null;
    }
    if (!this.drizzleRepo) {
      throw new Error(
        'Closure "designations.reads" is enabled but DatabaseService ' +
          'is not wired into DesignationsModule; refusing to silently ' +
          'fall back to Prisma',
      );
    }
    return { repository: this.drizzleRepo, tenantId: requireTenantId() };
  }

  /**
   * Dual-path write selection (packet16-J, blocked-entries pattern):
   * 'designations.writes' via DRIZZLE_CLOSURES /
   * DRIZZLE_CLOSURE_DESIGNATIONS_WRITES (+ optional
   * DRIZZLE_CLOSURE_DESIGNATIONS_WRITES_TENANTS cohort), gated by
   * DRIZZLE_DATABASE_ENABLED. Default off = Prisma; rollback is
   * flipping the flag off. The registry entry + env companions land
   * in the packet16 integration packet (not touched here; the
   * ClosureKey cast goes away then) — until registered, production
   * warns + fails to Prisma and dev/test throw on the unknown key.
   * Flags-unwired short-circuits before tenant context is touched.
   */
  private drizzleWrite(): {
    repository: DesignationsDrizzleRepository;
    tenantId: string;
  } | null {
    if (!this.flags) return null;
    const tenantId = getTenantContext()?.tenantId;
    if (
      !this.flags.isClosureEnabled(
        'designations.writes' as ClosureKey,
        tenantId,
      )
    ) {
      return null;
    }
    if (!this.drizzleRepo) {
      throw new Error(
        'Closure "designations.writes" is enabled but DatabaseService ' +
          'is not wired into DesignationsModule; refusing to silently ' +
          'fall back to Prisma',
      );
    }
    return { repository: this.drizzleRepo, tenantId: requireTenantId() };
  }

  async findAll() {
    const drizzle = this.drizzleRead();
    if (drizzle) {
      return drizzle.repository.findAll(drizzle.tenantId);
    }
    // Packet45-G shadow dual-read (designations.reads), OFF default;
    // designation writes are never shadowed/dual-executed.
    const prismaRead = () =>
      this.prisma.designation.findMany({ orderBy: { level: 'asc' } });
    const repo = this.drizzleRepo;
    const tenantId = getTenantContext()?.tenantId;
    return (
      shadowReadOrNull(
        this.shadow,
        'designations.reads',
        tenantId,
        prismaRead,
        repo && tenantId ? () => repo.findAll(tenantId) : null,
      ) ?? prismaRead()
    );
  }

  async findOne(id: string) {
    const drizzle = this.drizzleRead();
    const prismaRead = () =>
      this.prisma.designation.findFirst({ where: { id } });
    const repo = this.drizzleRepo;
    const tenantId = getTenantContext()?.tenantId;
    const designation = drizzle
      ? await drizzle.repository.findOne(drizzle.tenantId, id)
      : await (shadowReadOrNull(
          this.shadow,
          'designations.reads',
          tenantId,
          prismaRead,
          repo && tenantId ? () => repo.findOne(tenantId, id) : null,
        ) ?? prismaRead());
    if (!designation) throw new NotFoundException('Designation not found');
    return designation;
  }

  async create(dto: CreateDesignationDto) {
    const slug = dto.name.toLowerCase().replace(/\s+/g, '-');
    const drizzle = this.drizzleWrite();

    try {
      if (drizzle) {
        return await drizzle.repository.create(drizzle.tenantId, {
          name: dto.name,
          slug,
          level: dto.level ?? 0,
        });
      }
      const existing = await this.prisma.designation.findFirst({
        where: { name: dto.name },
      });
      if (existing)
        throw new ConflictException('Designation name already exists');
      return await this.prisma.designation.create({
        data: {
          name: dto.name,
          slug,
          level: dto.level ?? 0,
        },
      });
    } catch (err) {
      // Race + slug-collision guard: names differing only in case share a
      // slug, and concurrent creates can both pass the pre-check — P2002 on
      // name/slug surfaces as a friendly 409.
      if ((err as { code?: string } | null)?.code === 'P2002') {
        throw new ConflictException('Designation name already exists');
      }
      throw err;
    }
  }

  async update(id: string, dto: UpdateDesignationDto) {
    const data: any = { ...dto };
    if (dto.name) {
      data.slug = dto.name.toLowerCase().replace(/\s+/g, '-');
    }

    const drizzle = this.drizzleWrite();
    if (drizzle) {
      try {
        return await drizzle.repository.update(drizzle.tenantId, id, data);
      } catch (err) {
        const code = (err as { code?: string } | null)?.code;
        if (code === 'P2002') {
          throw new ConflictException('Designation name already exists');
        }
        if (code === 'P2025') {
          throw new NotFoundException('Designation not found');
        }
        throw err;
      }
    }

    await this.findOne(id);

    if (dto.name) {
      const existing = await this.prisma.designation.findFirst({
        where: { name: dto.name },
      });
      if (existing && existing.id !== id)
        throw new ConflictException('Designation name already exists');
    }

    try {
      return await this.prisma.designation.update({
        where: { id },
        data,
      });
    } catch (err) {
      if ((err as { code?: string } | null)?.code === 'P2002') {
        throw new ConflictException('Designation name already exists');
      }
      throw err;
    }
  }

  async remove(id: string) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      try {
        await drizzle.repository.remove(drizzle.tenantId, id);
      } catch (err) {
        if ((err as { code?: string } | null)?.code === 'P2025') {
          throw new NotFoundException('Designation not found');
        }
        throw err;
      }
      return { message: 'Deleted' };
    }

    await this.findOne(id);

    const employeeCount = await this.prisma.employee.count({
      where: { designationId: id },
    });
    if (employeeCount > 0)
      throw new ConflictException(
        'Cannot delete designation assigned to employees',
      );

    await this.prisma.designation.delete({ where: { id } });
    return { message: 'Deleted' };
  }
}
