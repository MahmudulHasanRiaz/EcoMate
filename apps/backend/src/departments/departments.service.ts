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
  type ShadowCompareService,
} from '../database/shadow';
import {
  getTenantContext,
  requireTenantId,
} from '../tenancy/tenant-context';
import { DepartmentsDrizzleRepository } from './departments-drizzle.repository';
import { CreateDepartmentDto } from './dto/create-department.dto';
import { UpdateDepartmentDto } from './dto/update-department.dto';

@Injectable()
export class DepartmentsService {
  private readonly drizzleReads?: DepartmentsDrizzleRepository;

  /**
   * DatabaseService and ClosureFlagsService are optional so existing
   * tests and any boot without those modules keep working on the
   * Prisma path (fail-to-Prisma). DepartmentsModule imports both;
   * construction never connects (lazy pool), so flag-off boot is
   * unchanged.
   */
  constructor(
    private prisma: PrismaService,
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional() @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
    @Optional() @Inject(SHADOW_COMPARE)
    private shadow?: ShadowCompareService,
  ) {
    this.drizzleReads = database
      ? new DepartmentsDrizzleRepository(database)
      : undefined;
  }

  /**
   * Dual-path read selection (T1 pilot): the closure-flag system is
   * the only enable path — 'departments.reads' via DRIZZLE_CLOSURES /
   * DRIZZLE_CLOSURE_DEPARTMENTS_READS (+ optional tenant cohort),
   * gated by the DRIZZLE_DATABASE_ENABLED master switch. Anything
   * else — flags unwired, default off, master off, cohort mismatch —
   * is the Prisma path. Rollback is flipping the closure flag off.
   *
   * The cohort check uses the tenant from request context when one
   * is present (cohort configured + no tenant = off, per closure-flag
   * semantics); requireTenantId() runs only once Drizzle is selected,
   * for the query itself, so the Prisma path never gains a tenant-
   * context requirement it did not have. Enabled but no
   * DatabaseService wired is a misconfiguration and throws — silently
   * serving Prisma would mask it, and a Drizzle error likewise
   * surfaces instead of falling back. Writes have their own
   * closure ('departments.writes', drizzleWrite below), including
   * their name/existence/employee-count pre-check reads (§3.6
   * conversion unit = tx/call closure).
   */
  private drizzleRead(): {
    repository: DepartmentsDrizzleRepository;
    tenantId: string;
  } | null {
    const tenantId = getTenantContext()?.tenantId;
    if (!this.flags?.isClosureEnabled('departments.reads', tenantId)) {
      return null;
    }
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "departments.reads" is enabled but DatabaseService ' +
          'is not wired into DepartmentsModule; refusing to silently ' +
          'fall back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  /**
   * Dual-path write selection (packet18a, categories pattern):
   * 'departments.writes' via DRIZZLE_CLOSURES /
   * DRIZZLE_CLOSURE_DEPARTMENTS_WRITES (+ optional _TENANTS cohort),
   * gated by DRIZZLE_DATABASE_ENABLED. Default off = Prisma;
   * rollback is flipping the flag off. Registry entry + env
   * companions land in the packet18 integration packet (not touched
   * here; the ClosureKey cast goes away then) — until registered,
   * production warns + fails to Prisma and dev/test throw on the
   * unknown key. Flags-unwired short-circuits first.
   */
  private drizzleWrite(): {
    repository: DepartmentsDrizzleRepository;
    tenantId: string;
  } | null {
    if (!this.flags) return null;
    const tenantId = getTenantContext()?.tenantId;
    if (
      !this.flags.isClosureEnabled('departments.writes' as ClosureKey, tenantId)
    ) {
      return null;
    }
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "departments.writes" is enabled but DatabaseService ' +
          'is not wired into DepartmentsModule; refusing to silently ' +
          'fall back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  /**
   * DEC-27 shadow dual-read (packet39-C): departments.reads is the
   * first soak candidate. Only reached on the Prisma live path
   * (closure flag OFF); Prisma result/error is the caller's exactly,
   * Drizzle runs detached for hashed-diff comparison only. Returns
   * null — caller runs Prisma directly, zero shadow overhead — when
   * shadow is unwired/OFF (shipped state), no Drizzle repository is
   * wired, or there is no tenant context to scope the shadow read.
   */
  private shadowRead<T>(
    prisma: () => Promise<T>,
    drizzle: (
      repository: DepartmentsDrizzleRepository,
      tenantId: string,
    ) => Promise<T>,
  ): Promise<T> | null {
    if (!this.shadow?.anyEnabled || !this.drizzleReads) return null;
    const tenantId = getTenantContext()?.tenantId;
    if (!tenantId) return null;
    const repository = this.drizzleReads;
    return this.shadow.runRead({
      key: 'departments.reads',
      tenantId,
      prisma,
      drizzle: () => drizzle(repository, tenantId),
    });
  }

  private slugify(name: string) {
    return name.toLowerCase().replace(/\s+/g, '-');
  }

  async findAll(page = 1, perPage = 20, isActive?: boolean) {
    perPage = Math.min(100, Math.max(1, Math.floor(perPage) || 20));

    const drizzle = this.drizzleRead();
    let data: unknown[];
    let total: number;
    if (drizzle) {
      ({ data, total } = await drizzle.repository.findAll(
        drizzle.tenantId,
        page,
        perPage,
        isActive,
      ));
    } else {
      const where: any = {};
      if (isActive !== undefined) where.isActive = isActive;
      const prismaRead = async (): Promise<{
        data: unknown[];
        total: number;
      }> => {
        const [rows, count] = await Promise.all([
          this.prisma.department.findMany({
            where,
            skip: (page - 1) * perPage,
            take: perPage,
            orderBy: { createdAt: 'desc' },
          }),
          this.prisma.department.count({ where }),
        ]);
        return { data: rows, total: count };
      };
      ({ data, total } = await (this.shadowRead(prismaRead, (repo, tenantId) =>
        repo.findAll(tenantId, page, perPage, isActive),
      ) ?? prismaRead()));
    }

    return {
      data,
      meta: { total, page, perPage, totalPages: Math.ceil(total / perPage) },
    };
  }

  async findOne(id: string) {
    const drizzle = this.drizzleRead();
    const prismaRead = () =>
      this.prisma.department.findFirst({
        where: { id },
      });
    const department = drizzle
      ? await drizzle.repository.findOne(drizzle.tenantId, id)
      : await (this.shadowRead(prismaRead, (repo, tenantId) =>
          repo.findOne(tenantId, id),
        ) ?? prismaRead());
    if (!department) throw new NotFoundException('Department not found');
    return department;
  }

  async create(dto: CreateDepartmentDto) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      try {
        return await drizzle.repository.create(drizzle.tenantId, {
          name: dto.name,
          slug: this.slugify(dto.name),
          description: dto.description,
          isActive: dto.isActive ?? true,
        });
      } catch (err) {
        if ((err as { code?: string } | null)?.code === 'P2002') {
          throw new ConflictException('Department name already exists');
        }
        throw err;
      }
    }
    const existing = await this.prisma.department.findFirst({
      where: { name: dto.name },
    });
    if (existing)
      throw new ConflictException('Department name already exists');

    try {
      return await this.prisma.department.create({
        data: {
          name: dto.name,
          slug: this.slugify(dto.name),
          description: dto.description,
          isActive: dto.isActive ?? true,
        },
      });
    } catch (err) {
      // Race + slug-collision guard: names differing only in case share a
      // slug, and concurrent creates can both pass the pre-check — P2002 on
      // name/slug surfaces as a friendly 409.
      if ((err as { code?: string } | null)?.code === 'P2002') {
        throw new ConflictException('Department name already exists');
      }
      throw err;
    }
  }

  async update(id: string, dto: UpdateDepartmentDto) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      try {
        return await drizzle.repository.update(drizzle.tenantId, id, {
          ...(dto.name !== undefined ? { name: dto.name } : {}),
          ...(dto.name ? { slug: this.slugify(dto.name) } : {}),
          ...(dto.description !== undefined
            ? { description: dto.description }
            : {}),
          ...(dto.isActive !== undefined ? { isActive: dto.isActive } : {}),
        });
      } catch (err) {
        const code = (err as { code?: string } | null)?.code;
        if (code === 'P2025') {
          throw new NotFoundException('Department not found');
        }
        if (code === 'P2002') {
          throw new ConflictException('Department name already exists');
        }
        throw err;
      }
    }
    await this.findOne(id);

    if (dto.name) {
      const existing = await this.prisma.department.findFirst({
        where: { name: dto.name },
      });
      if (existing && existing.id !== id)
        throw new ConflictException('Department name already exists');
    }

    const data: any = { ...dto };
    if (dto.name) {
      data.slug = this.slugify(dto.name);
    }

    try {
      return await this.prisma.department.update({
        where: { id },
        data,
      });
    } catch (err) {
      if ((err as { code?: string } | null)?.code === 'P2002') {
        throw new ConflictException('Department name already exists');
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
          throw new NotFoundException('Department not found');
        }
        throw err;
      }
      return { message: 'Deleted' };
    }
    await this.findOne(id);

    const employeeCount = await this.prisma.employee.count({
      where: { departmentId: id },
    });
    if (employeeCount > 0)
      throw new ConflictException('Department is assigned to employees');

    await this.prisma.department.delete({ where: { id } });
    return { message: 'Deleted' };
  }
}