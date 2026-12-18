import {
  BadRequestException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { FeatureFlagsService } from '@ecomate/feature-flags';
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
import { JobPostingsDrizzleRepository } from './job-postings-drizzle.repository';
import {
  JobPostingsDepartmentDesignationExistenceDrizzleRepository,
  selectJobPostingsDepartmentDesignationExistence,
} from './job-postings-department-designation-existence-drizzle.repository';
import {
  JobPostingsUniqueSlugProbeDrizzleRepository,
  selectJobPostingsUniqueSlugProbe,
} from './job-postings-unique-slug-probe-drizzle.repository';
import { assertCareersFeature } from './careers-feature';
import { CreateJobPostingDto } from './dto/create-job-posting.dto';
import { UpdateJobPostingDto } from './dto/update-job-posting.dto';

const MAX_PER_PAGE = 100;

const POSTING_INCLUDE = {
  department: { select: { id: true, name: true, slug: true } },
  designation: { select: { id: true, name: true, slug: true } },
} as const;

function slugify(title: string): string {
  const slug = title
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || 'job';
}

function toPage(value?: string): number {
  const n = parseInt(value ?? '1', 10);
  return Number.isFinite(n) && n > 0 ? n : 1;
}

function toPerPage(value?: string): number {
  const n = parseInt(value ?? '20', 10);
  if (!Number.isFinite(n) || n <= 0) return 20;
  return Math.min(n, MAX_PER_PAGE);
}

/**
 * Public visibility rule: PUBLISHED and (no deadline OR deadline in the
 * future). A posting whose deadline has passed stops being listed or
 * openable — its admin record stays for the HR panel.
 */
function publicWhere(now: Date): Record<string, unknown> {
  return {
    status: 'PUBLISHED',
    OR: [{ deadline: null }, { deadline: { gt: now } }],
  };
}

@Injectable()
export class JobPostingsService {
  private readonly drizzleReads?: JobPostingsDrizzleRepository;
  private readonly departmentDesignationExistenceRepo?: JobPostingsDepartmentDesignationExistenceDrizzleRepository;
  private readonly uniqueSlugProbeRepo?: JobPostingsUniqueSlugProbeDrizzleRepository;

  /**
   * DatabaseService and ClosureFlagsService are optional so existing
   * tests and any boot without those modules keep working on the
   * Prisma path (fail-to-Prisma). JobPostingsModule imports both;
   * construction never connects (lazy pool), so flag-off boot is
   * unchanged.
   */
  constructor(
    private readonly prisma: PrismaService,
    private readonly featureFlags: FeatureFlagsService,
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
    @Optional()
    @Inject(SHADOW_COMPARE)
    private shadow?: ShadowCompareService,
  ) {
    this.drizzleReads = database
      ? new JobPostingsDrizzleRepository(database)
      : undefined;
    this.departmentDesignationExistenceRepo = database
      ? new JobPostingsDepartmentDesignationExistenceDrizzleRepository(database)
      : undefined;
    this.uniqueSlugProbeRepo = database
      ? new JobPostingsUniqueSlugProbeDrizzleRepository(database)
      : undefined;
  }

  /**
   * Dual-path read selection (packet5, coupons pattern): the
   * closure-flag system is the only enable path —
   * 'job-postings.reads' via DRIZZLE_CLOSURES /
   * DRIZZLE_CLOSURE_JOB_POSTINGS_READS (+ optional tenant cohort),
   * gated by the DRIZZLE_DATABASE_ENABLED master switch. Anything
   * else — flags unwired, default off, master off, cohort mismatch —
   * is the Prisma path. Rollback is flipping the closure flag off.
   *
   * Writes have their own closure ('job-postings.writes',
   * drizzleWrite below); job applications live in their own module,
   * untouched. See job-postings-drizzle.repository.ts header.
   *
   * PUBLIC-ROUTE CAVEAT (brands precedent): listPublic/
   * findPublicBySlug serve the @Public() /jobs routes, which on the
   * Prisma path carry no tenant filter in the query (RLS under the
   * resolved tenant context does the scoping). The Drizzle path
   * needs an explicit tenant id, so with the closure enabled a
   * public request WITHOUT tenant context throws
   * TENANT_CONTEXT_REQUIRED here instead of serving rows —
   * fail-closed, identical to brands' public reads. Do not enable
   * 'job-postings.reads' until public /jobs traffic is proven to
   * always carry tenant context (golden/staging proof, DEC-22).
   * With a tenant cohort configured, a no-context request stays on
   * Prisma (cohort membership unproven).
   *
   * The cohort check uses the tenant from request context when one
   * is present; requireTenantId() runs only once Drizzle is
   * selected, for the query itself, so the Prisma path never gains a
   * tenant-context requirement it did not have. Enabled but no
   * DatabaseService wired is a misconfiguration and throws —
   * silently serving Prisma would mask it, and a Drizzle error
   * likewise surfaces instead of falling back.
   *
   * 'job-postings.reads' is registered in
   * closure-flags.registry.ts with env companions (packet5
   * integration); defaults off.
   */
  private drizzleRead(): {
    repository: JobPostingsDrizzleRepository;
    tenantId: string;
  } | null {
    const tenantId = getTenantContext()?.tenantId;
    if (!this.flags?.isClosureEnabled('job-postings.reads', tenantId)) {
      return null;
    }
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "job-postings.reads" is enabled but DatabaseService ' +
          'is not wired into JobPostingsModule; refusing to silently ' +
          'fall back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  /**
   * Dual-path write selection (packet17-E, designations pattern):
   * 'job-postings.writes' via DRIZZLE_CLOSURES / cohort, gated by
   * DRIZZLE_DATABASE_ENABLED. Default off = Prisma; rollback is
   * flipping the flag off. Registry entry + env companions land in
   * the packet17 integration packet (not touched here; the
   * ClosureKey cast goes away then) — until registered, production
   * warns + fails to Prisma and dev/test throw on the unknown key.
   * Flags-unwired short-circuits before tenant context is touched.
   */
  private drizzleWrite(): {
    repository: JobPostingsDrizzleRepository;
    tenantId: string;
  } | null {
    if (!this.flags) return null;
    const tenantId = getTenantContext()?.tenantId;
    if (
      !this.flags.isClosureEnabled(
        'job-postings.writes' as ClosureKey,
        tenantId,
      )
    ) {
      return null;
    }
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "job-postings.writes" is enabled but DatabaseService ' +
          'is not wired into JobPostingsModule; refusing to silently ' +
          'fall back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  // ── Public ──────────────────────────────────────────────────────────────
  // NOTE: public reads are intentionally NOT feature-gated. Option B keeps
  // /careers live for every tenant; only the apply affordance (and all of
  // the HR-panel side) is gated. Gating the list would blank the page on a
  // licence-fetch failure, which yields features: [].

  async listPublic(query: {
    department?: string;
    type?: string;
    location?: string;
    page?: string;
    perPage?: string;
  }) {
    const page = toPage(query.page);
    const perPage = toPerPage(query.perPage);
    const now = new Date();
    const drizzle = this.drizzleRead();
    if (drizzle) {
      return drizzle.repository.listPublic(drizzle.tenantId, {
        department: query.department,
        type: query.type,
        location: query.location,
        page,
        perPage,
        now,
      });
    }
    // Packet43-G shadow dual-read (job-postings.reads), OFF default;
    // shared `now` so deadline boundary cannot invent a diff.
    const prismaRead = async () => {
      const where: Record<string, unknown> = publicWhere(now);
      if (query.type) where.employmentType = query.type;
      if (query.location) {
        where.location = { contains: query.location, mode: 'insensitive' };
      }
      if (query.department) {
        const dept = await this.prisma.department.findFirst({
          where: {
            OR: [{ id: query.department }, { slug: query.department }],
          },
          select: { id: true },
        });
        if (!dept) {
          return {
            data: [],
            meta: { total: 0, page, perPage, totalPages: 0 },
          };
        }
        where.departmentId = dept.id;
      }
      const [data, total] = await Promise.all([
        this.prisma.jobPosting.findMany({
          where,
          include: POSTING_INCLUDE,
          skip: (page - 1) * perPage,
          take: perPage,
          orderBy: [{ sortOrder: 'asc' }, { createdAt: 'desc' }],
        }),
        this.prisma.jobPosting.count({ where }),
      ]);
      return {
        data,
        meta: { total, page, perPage, totalPages: Math.ceil(total / perPage) },
      };
    };
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    return (
      shadowReadOrNull(
        this.shadow,
        'job-postings.reads',
        tenantId,
        prismaRead,
        repo && tenantId
          ? () =>
              repo.listPublic(tenantId, {
                department: query.department,
                type: query.type,
                location: query.location,
                page,
                perPage,
                now,
              })
          : null,
      ) ?? prismaRead()
    );
  }

  async findPublicBySlug(slug: string) {
    const drizzle = this.drizzleRead();
    const prismaRead = () =>
      this.prisma.jobPosting.findFirst({
        where: { slug },
        include: POSTING_INCLUDE,
      });
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    const posting = drizzle
      ? await drizzle.repository.findPublicBySlug(drizzle.tenantId, slug)
      : await (shadowReadOrNull(
          this.shadow,
          'job-postings.reads',
          tenantId,
          prismaRead,
          repo && tenantId ? () => repo.findPublicBySlug(tenantId, slug) : null,
        ) ?? prismaRead());
    if (!posting) throw new NotFoundException('Job posting not found');
    if (posting.status !== 'PUBLISHED') {
      throw new NotFoundException('Job posting not found');
    }
    if (posting.deadline && posting.deadline <= new Date()) {
      throw new NotFoundException('Job posting not found');
    }
    return posting;
  }

  // ── Admin (HR panel) ────────────────────────────────────────────────────

  async listAdmin(query: { status?: string; page?: string; perPage?: string }) {
    assertCareersFeature(this.featureFlags);
    const page = toPage(query.page);
    const perPage = toPerPage(query.perPage);
    const drizzle = this.drizzleRead();
    if (drizzle) {
      return drizzle.repository.listAdmin(drizzle.tenantId, {
        status: query.status,
        page,
        perPage,
      });
    }
    const prismaRead = async () => {
      const where: Record<string, unknown> = {};
      if (query.status) where.status = query.status;
      const [data, total] = await Promise.all([
        this.prisma.jobPosting.findMany({
          where,
          include: {
            ...POSTING_INCLUDE,
            _count: { select: { applications: true } },
          },
          skip: (page - 1) * perPage,
          take: perPage,
          orderBy: [{ sortOrder: 'asc' }, { createdAt: 'desc' }],
        }),
        this.prisma.jobPosting.count({ where }),
      ]);
      return {
        data,
        meta: { total, page, perPage, totalPages: Math.ceil(total / perPage) },
      };
    };
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    return (
      shadowReadOrNull(
        this.shadow,
        'job-postings.reads',
        tenantId,
        prismaRead,
        repo && tenantId
          ? () =>
              repo.listAdmin(tenantId, { status: query.status, page, perPage })
          : null,
      ) ?? prismaRead()
    );
  }

  async findAdmin(id: string) {
    assertCareersFeature(this.featureFlags);
    const drizzle = this.drizzleRead();
    const prismaRead = () =>
      this.prisma.jobPosting.findFirst({
        where: { id },
        include: {
          ...POSTING_INCLUDE,
          _count: { select: { applications: true } },
        },
      });
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    const posting = drizzle
      ? await drizzle.repository.findAdmin(drizzle.tenantId, id)
      : await (shadowReadOrNull(
          this.shadow,
          'job-postings.reads',
          tenantId,
          prismaRead,
          repo && tenantId ? () => repo.findAdmin(tenantId, id) : null,
        ) ?? prismaRead());
    if (!posting) throw new NotFoundException('Job posting not found');
    return posting;
  }

  async create(dto: CreateJobPostingDto, createdById?: string) {
    assertCareersFeature(this.featureFlags);
    const validateSalary = () => {
      if (
        dto.salaryMin !== undefined &&
        dto.salaryMax !== undefined &&
        dto.salaryMax < dto.salaryMin
      ) {
        throw new BadRequestException(
          'salaryMax must not be less than salaryMin',
        );
      }
    };
    const data = {
      title: dto.title,
      departmentId: dto.departmentId ?? null,
      designationId: dto.designationId ?? null,
      location: dto.location,
      employmentType: dto.employmentType ?? 'Full-time',
      salaryMin: dto.salaryMin ?? null,
      salaryMax: dto.salaryMax ?? null,
      salaryDisplay: dto.salaryDisplay ?? null,
      description: dto.description,
      requirements: dto.requirements ?? null,
      responsibilities: dto.responsibilities ?? null,
      benefits: (dto.benefits ?? null) as unknown as Prisma.InputJsonValue,
      deadline: dto.deadline ? new Date(dto.deadline) : null,
      status: dto.status ?? 'DRAFT',
      sortOrder: dto.sortOrder ?? 0,
      createdById: createdById ?? null,
    };
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      return drizzle.repository.create(
        drizzle.tenantId,
        data,
        slugify(dto.title),
        validateSalary,
      );
    }
    await this.assertDepartmentAndDesignation(
      dto.departmentId,
      dto.designationId,
    );
    validateSalary();
    const slug = await this.uniqueSlug(slugify(dto.title));
    return this.prisma.jobPosting.create({
      data: { slug, ...data },
      include: POSTING_INCLUDE,
    });
  }

  async update(id: string, dto: UpdateJobPostingDto) {
    assertCareersFeature(this.featureFlags);
    const validateSalary = (existing: {
      salaryMin: number | null;
      salaryMax: number | null;
    }) => {
      const salaryMin = dto.salaryMin ?? existing.salaryMin;
      const salaryMax = dto.salaryMax ?? existing.salaryMax;
      if (
        salaryMin !== null &&
        salaryMax !== null &&
        salaryMin !== undefined &&
        salaryMax !== undefined &&
        salaryMax < salaryMin
      ) {
        throw new BadRequestException(
          'salaryMax must not be less than salaryMin',
        );
      }
    };

    const data: Record<string, unknown> = {};
    if (dto.title !== undefined) data.title = dto.title;
    if (dto.departmentId !== undefined) data.departmentId = dto.departmentId;
    if (dto.designationId !== undefined) data.designationId = dto.designationId;
    if (dto.location !== undefined) data.location = dto.location;
    if (dto.employmentType !== undefined)
      data.employmentType = dto.employmentType;
    if (dto.salaryMin !== undefined) data.salaryMin = dto.salaryMin;
    if (dto.salaryMax !== undefined) data.salaryMax = dto.salaryMax;
    if (dto.salaryDisplay !== undefined) data.salaryDisplay = dto.salaryDisplay;
    if (dto.description !== undefined) data.description = dto.description;
    if (dto.requirements !== undefined) data.requirements = dto.requirements;
    if (dto.responsibilities !== undefined)
      data.responsibilities = dto.responsibilities;
    if (dto.benefits !== undefined) {
      data.benefits = dto.benefits as unknown as Prisma.InputJsonValue;
    }
    if (dto.deadline !== undefined) {
      data.deadline = dto.deadline ? new Date(dto.deadline) : null;
    }
    if (dto.status !== undefined) data.status = dto.status;
    if (dto.sortOrder !== undefined) data.sortOrder = dto.sortOrder;

    const drizzle = this.drizzleWrite();
    if (drizzle) {
      try {
        return await drizzle.repository.update(
          drizzle.tenantId,
          id,
          data,
          validateSalary,
        );
      } catch (err) {
        if ((err as { code?: string } | null)?.code === 'P2025') {
          throw new NotFoundException('Job posting not found');
        }
        throw err;
      }
    }

    const existing = await this.prisma.jobPosting.findFirst({
      where: { id },
    });
    if (!existing) throw new NotFoundException('Job posting not found');
    await this.assertDepartmentAndDesignation(
      dto.departmentId ?? undefined,
      dto.designationId ?? undefined,
    );
    validateSalary(existing);

    return this.prisma.jobPosting.update({
      where: { id },
      data,
      include: POSTING_INCLUDE,
    });
  }

  private async assertDepartmentAndDesignation(
    departmentId?: string | null,
    designationId?: string | null,
  ): Promise<void> {
    // Packet59-B dual-path
    // ('job-postings.department-designation-existence',
    // flag OFF = exact Prisma legs below): the existence
    // reads only, standalone before the posting
    // create/update + salary legs they gate (those stay
    // Prisma / 'job-postings.writes' on both paths; no
    // transaction split — the Prisma leg is sequential
    // calls). The 404 throws stay shared, department
    // first and short-circuiting. Prisma already selects
    // id only, so no divergence. Id-less gate is a no-op
    // (selector not consulted); context-less stays Prisma;
    // enabled-but-unwired throws. See
    // job-postings-department-designation-existence-drizzle.repository.ts.
    const drizzle =
      departmentId || designationId
        ? selectJobPostingsDepartmentDesignationExistence(
            this.flags,
            this.departmentDesignationExistenceRepo,
          )
        : null;
    // Packet60-G shadow (OFF): id-only existence dual-read
    // compare per leg (department first, short-circuiting,
    // exactly as live); posting create/update/salary/slug
    // legs never dual-executed.
    const tenantId = getTenantContext()?.tenantId;
    const repo = this.departmentDesignationExistenceRepo;
    if (departmentId) {
      const prismaLeg = async () =>
        this.prisma.department.findFirst({
          where: { id: departmentId },
          select: { id: true },
        });
      const dept = drizzle
        ? await drizzle.repository.findDepartmentId(
            drizzle.tenantId,
            departmentId,
          )
        : ((await shadowReadOrNull(
            this.shadow,
            'job-postings.department-designation-existence',
            tenantId,
            prismaLeg,
            repo && tenantId
              ? () => repo.findDepartmentId(tenantId, departmentId)
              : null,
          )) ?? (await prismaLeg()));
      if (!dept) throw new NotFoundException('Department not found');
    }
    if (designationId) {
      const prismaLeg = async () =>
        this.prisma.designation.findFirst({
          where: { id: designationId },
          select: { id: true },
        });
      const des = drizzle
        ? await drizzle.repository.findDesignationId(
            drizzle.tenantId,
            designationId,
          )
        : ((await shadowReadOrNull(
            this.shadow,
            'job-postings.department-designation-existence',
            tenantId,
            prismaLeg,
            repo && tenantId
              ? () => repo.findDesignationId(tenantId, designationId)
              : null,
          )) ?? (await prismaLeg()));
      if (!des) throw new NotFoundException('Designation not found');
    }
  }

  private async uniqueSlug(base: string): Promise<string> {
    // Packet62-B dual-path ('job-postings.unique-slug-probe',
    // flag OFF = exact Prisma probe below): the id-only
    // slug-existence reads only, standalone before the
    // posting create they feed (create/salary legs stay
    // Prisma / 'job-postings.writes' on both paths; no
    // transaction split — sequential standalone probes,
    // one read-only tx per candidate). The candidate loop
    // stays shared; Prisma already selects id only, so no
    // divergence. Context-less stays Prisma;
    // enabled-but-unwired throws before any probe. See
    // job-postings-unique-slug-probe-drizzle.repository.ts.
    const drizzle = selectJobPostingsUniqueSlugProbe(
      this.flags,
      this.uniqueSlugProbeRepo,
    );
    let candidate = base;
    let n = 2;
    // Packet64-G shadow (OFF): candidate id-probe dual-read
    // compare only; posting create/salary legs are never
    // dual-executed. Prisma probe is live truth per candidate.
    const tenantId = getTenantContext()?.tenantId;
    const repo = this.uniqueSlugProbeRepo;
    for (;;) {
      const slug = candidate;
      const prismaLeg = () =>
        this.prisma.jobPosting.findFirst({
          where: { slug },
          select: { id: true },
        });
      const hit = drizzle
        ? await drizzle.repository.findPostingIdBySlug(
            drizzle.tenantId,
            slug,
          )
        : ((await shadowReadOrNull(
            this.shadow,
            'job-postings.unique-slug-probe',
            tenantId,
            prismaLeg,
            repo && tenantId
              ? () => repo.findPostingIdBySlug(tenantId, slug)
              : null,
          )) ?? (await prismaLeg()));
      if (!hit) return candidate;
      candidate = `${base}-${n++}`;
    }
  }
}
