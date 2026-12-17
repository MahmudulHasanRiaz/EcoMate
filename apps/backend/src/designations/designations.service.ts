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
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import {
  getTenantContext,
  requireTenantId,
} from '../tenancy/tenant-context';
import { DesignationsDrizzleRepository } from './designations-drizzle.repository';
import { CreateDesignationDto } from './dto/create-designation.dto';
import { UpdateDesignationDto } from './dto/update-designation.dto';

@Injectable()
export class DesignationsService {
  private readonly drizzleReads?: DesignationsDrizzleRepository;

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
    @Optional() @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
  ) {
    this.drizzleReads = database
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
   * surfaces instead of falling back. Writes stay on Prisma;
   * update/remove only inherit the flipped existence check via
   * findOne (they were never atomic with it on the Prisma path
   * either).
   */
  private drizzleRead(): {
    repository: DesignationsDrizzleRepository;
    tenantId: string;
  } | null {
    const tenantId = getTenantContext()?.tenantId;
    if (!this.flags?.isClosureEnabled('designations.reads', tenantId)) {
      return null;
    }
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "designations.reads" is enabled but DatabaseService ' +
          'is not wired into DesignationsModule; refusing to silently ' +
          'fall back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  async findAll() {
    const drizzle = this.drizzleRead();
    if (drizzle) {
      return drizzle.repository.findAll(drizzle.tenantId);
    }
    return this.prisma.designation.findMany({
      orderBy: { level: 'asc' },
    });
  }

  async findOne(id: string) {
    const drizzle = this.drizzleRead();
    const designation = drizzle
      ? await drizzle.repository.findOne(drizzle.tenantId, id)
      : await this.prisma.designation.findFirst({
          where: { id },
        });
    if (!designation) throw new NotFoundException('Designation not found');
    return designation;
  }

  async create(dto: CreateDesignationDto) {
    const slug = dto.name.toLowerCase().replace(/\s+/g, '-');

    const existing = await this.prisma.designation.findFirst({
      where: { name: dto.name },
    });
    if (existing)
      throw new ConflictException('Designation name already exists');

    try {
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
    await this.findOne(id);

    if (dto.name) {
      const existing = await this.prisma.designation.findFirst({
        where: { name: dto.name },
      });
      if (existing && existing.id !== id)
        throw new ConflictException('Designation name already exists');
    }

    const data: any = { ...dto };
    if (dto.name) {
      data.slug = dto.name.toLowerCase().replace(/\s+/g, '-');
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
