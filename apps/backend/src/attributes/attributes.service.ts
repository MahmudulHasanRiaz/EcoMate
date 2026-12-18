import {
  Inject,
  Injectable,
  NotFoundException,
  ConflictException,
  BadRequestException,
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
import { AttributesDrizzleRepository } from './attributes-drizzle.repository';
import {
  AttributesAddValueExistenceDrizzleRepository,
  selectAttributesAddValueExistence,
} from './attributes-add-value-existence-drizzle.repository';
import {
  AttributesCreateNameExistenceDrizzleRepository,
  selectAttributesCreateNameExistence,
} from './attributes-create-name-existence-drizzle.repository';
import {
  AttributesUpdateExistenceDrizzleRepository,
  selectAttributesUpdateExistence,
} from './attributes-update-existence-drizzle.repository';
import {
  CreateAttributeDto,
  UpdateAttributeDto,
  CreateAttributeValueDto,
  UpdateAttributeValueDto,
} from './dto/attribute.dto';

const COLOR_MAP: Record<string, string> = {
  red: '#EF4444',
  blue: '#3B82F6',
  green: '#22C55E',
  yellow: '#EAB308',
  orange: '#F97316',
  purple: '#A855F7',
  pink: '#EC4899',
  brown: '#92400E',
  grey: '#6B7280',
  gray: '#6B7280',
  black: '#000000',
  white: '#FFFFFF',
  cyan: '#06B6D4',
  teal: '#14B8A6',
  lime: '#84CC16',
  amber: '#F59E0B',
  indigo: '#6366F1',
  violet: '#8B5CF6',
  fuchsia: '#D946EF',
  rose: '#F43F5E',
  navy: '#1E3A5F',
  maroon: '#800020',
  coral: '#FF7F50',
  gold: '#D4AF37',
  silver: '#C0C0C0',
  beige: '#F5F5DC',
  khaki: '#C3B091',
  ivory: '#FFFFF0',
  burgundy: '#800020',
  mint: '#98FF98',
  lavender: '#E6E6FA',
  peach: '#FFDAB9',
  turquoise: '#40E0D0',
  salmon: '#FA8072',
  plum: '#DDA0DD',
  olive: '#808000',
};

function nameToHex(name: string): string {
  const key = name.toLowerCase().trim();
  if (COLOR_MAP[key]) return COLOR_MAP[key];
  let hash = 0;
  for (let i = 0; i < key.length; i++) {
    hash = key.charCodeAt(i) + ((hash << 5) - hash);
  }
  const hue = ((hash % 360) + 360) % 360;
  return hslToHex(hue, 55, 45);
}

function hslToHex(h: number, s: number, l: number): string {
  s /= 100;
  l /= 100;
  const a = s * Math.min(l, 1 - l);
  const f = (n: number) => {
    const k = (n + h / 30) % 12;
    const color = l - a * Math.max(Math.min(k - 3, 9 - k, 1), -1);
    return Math.round(255 * color)
      .toString(16)
      .padStart(2, '0');
  };
  return `#${f(0)}${f(8)}${f(4)}`;
}

@Injectable()
export class AttributesService {
  private readonly drizzleReads?: AttributesDrizzleRepository;
  private readonly addValueExistenceRepo?: AttributesAddValueExistenceDrizzleRepository;
  private readonly createNameExistenceRepo?: AttributesCreateNameExistenceDrizzleRepository;
  private readonly updateExistenceRepo?: AttributesUpdateExistenceDrizzleRepository;

  /**
   * DatabaseService and ClosureFlagsService are optional so existing
   * tests and any boot without those modules keep working on the
   * Prisma path (fail-to-Prisma). AttributesModule imports both;
   * construction never connects (lazy pool), so flag-off boot is
   * unchanged.
   */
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
      ? new AttributesDrizzleRepository(database)
      : undefined;
    this.addValueExistenceRepo = database
      ? new AttributesAddValueExistenceDrizzleRepository(database)
      : undefined;
    this.createNameExistenceRepo = database
      ? new AttributesCreateNameExistenceDrizzleRepository(database)
      : undefined;
    this.updateExistenceRepo = database
      ? new AttributesUpdateExistenceDrizzleRepository(database)
      : undefined;
  }

  /**
   * Dual-path read selection (T2-prep, designations pattern): the
   * closure-flag system is the only enable path — 'attributes.reads'
   * via DRIZZLE_CLOSURES / DRIZZLE_CLOSURE_ATTRIBUTES_READS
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
   * ('attributes.writes', drizzleWrite below) with their existence
   * checks folded into the write tx.
   */
  private drizzleRead(): {
    repository: AttributesDrizzleRepository;
    tenantId: string;
  } | null {
    const tenantId = getTenantContext()?.tenantId;
    if (!this.flags?.isClosureEnabled('attributes.reads', tenantId)) {
      return null;
    }
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "attributes.reads" is enabled but DatabaseService ' +
          'is not wired into AttributesModule; refusing to silently ' +
          'fall back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  /**
   * Dual-path write selection (packet17-D, designations pattern):
   * 'attributes.writes' via DRIZZLE_CLOSURES /
   * DRIZZLE_CLOSURE_ATTRIBUTES_WRITES (+ optional _TENANTS cohort),
   * gated by DRIZZLE_DATABASE_ENABLED. Default off = Prisma;
   * rollback is flipping the flag off. Registry entry + env
   * companions land in the packet17 integration packet (not touched
   * here; the ClosureKey cast goes away then) — until registered,
   * production warns + fails to Prisma and dev/test throw on the
   * unknown key. Flags-unwired short-circuits first.
   */
  private drizzleWrite(): {
    repository: AttributesDrizzleRepository;
    tenantId: string;
  } | null {
    if (!this.flags) return null;
    const tenantId = getTenantContext()?.tenantId;
    if (
      !this.flags.isClosureEnabled('attributes.writes' as ClosureKey, tenantId)
    ) {
      return null;
    }
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "attributes.writes" is enabled but DatabaseService ' +
          'is not wired into AttributesModule; refusing to silently ' +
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
    // Packet42-G shadow dual-read (attributes.reads), OFF = Prisma.
    const prismaRead = () =>
      this.prisma.attribute.findMany({
        include: { values: { orderBy: { sortOrder: 'asc' } } },
        orderBy: { createdAt: 'desc' },
      });
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    return (
      shadowReadOrNull(
        this.shadow,
        'attributes.reads',
        tenantId,
        prismaRead,
        repo && tenantId ? () => repo.findAll(tenantId) : null,
      ) ?? prismaRead()
    );
  }

  async findOne(id: string) {
    const drizzle = this.drizzleRead();
    const prismaRead = () =>
      this.prisma.attribute.findFirst({
        where: { id },
        include: { values: { orderBy: { sortOrder: 'asc' } } },
      });
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    const attr = drizzle
      ? await drizzle.repository.findOne(drizzle.tenantId, id)
      : await (shadowReadOrNull(
          this.shadow,
          'attributes.reads',
          tenantId,
          prismaRead,
          repo && tenantId ? () => repo.findOne(tenantId, id) : null,
        ) ?? prismaRead());
    if (!attr) throw new NotFoundException('Attribute not found');
    return attr;
  }

  async create(dto: CreateAttributeDto) {
    // Dedupe DTO values (first wins): AttributeValue is unique on
    // (tenantId, attributeId, value), so a repeated value in one
    // createMany would fail the whole create with P2002.
    const seen = new Set<string>();
    const values = (dto.values ?? []).filter((v) => {
      if (seen.has(v.value)) return false;
      seen.add(v.value);
      return true;
    });
    const resolvedValues = values.map((v) => ({
      value: v.value,
      hexCode: v.hexCode || nameToHex(v.value),
      sortOrder: v.sortOrder ?? 0,
    }));

    const drizzle = this.drizzleWrite();
    try {
      if (drizzle) {
        return await drizzle.repository.create(
          drizzle.tenantId,
          dto.name,
          resolvedValues,
        );
      }
      // Packet64-B dual-path
      // ('attributes.create-name-existence', flag OFF =
      // exact Prisma probe below): the name 409
      // existence gate only, standalone before the
      // create it feeds (create + nested values stay
      // Prisma / 'attributes.writes' on both paths; no
      // transaction split). Probe narrows full row to
      // id (existence only consumed; pinned read-width).
      // Context-less stays Prisma; enabled-but-unwired
      // throws before any probe. See
      // attributes-create-name-existence-drizzle.repository.ts.
      const existence = selectAttributesCreateNameExistence(
        this.flags,
        this.createNameExistenceRepo,
      );
      // Packet65-G shadow (OFF): 409 id-gate dual-read
      // compare only (id-only compare shape; Prisma
      // probe narrowed to the consumed id); the create
      // + nested values are never dual-executed.
      const tenantId = getTenantContext()?.tenantId;
      const repo = this.createNameExistenceRepo;
      const prismaLeg = () =>
        this.prisma.attribute.findFirst({
          where: { name: dto.name },
          select: { id: true },
        });
      const existing = existence
        ? await existence.repository.findAttributeIdByName(
            existence.tenantId,
            dto.name,
          )
        : ((await shadowReadOrNull(
            this.shadow,
            'attributes.create-name-existence',
            tenantId,
            prismaLeg,
            repo && tenantId
              ? () => repo.findAttributeIdByName(tenantId, dto.name)
              : null,
          )) ?? (await prismaLeg()));
      if (existing) throw new ConflictException('Attribute already exists');
      return await this.prisma.attribute.create({
        data: {
          name: dto.name,
          values: values.length
            ? { createMany: { data: resolvedValues } }
            : undefined,
        },
        include: { values: true },
      });
    } catch (err) {
      // Lost a create race on the (tenantId, name) / value unique.
      if ((err as { code?: string })?.code === 'P2002') {
        throw new ConflictException('Attribute already exists');
      }
      throw err;
    }
  }

  async update(id: string, dto: UpdateAttributeDto) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      return drizzle.repository.update(drizzle.tenantId, id, dto);
    }
    // Packet65-B dual-path
    // ('attributes.update-existence', flag OFF =
    // exact Prisma probe below): the attribute 404
    // existence gate only, standalone before the
    // swatchFit validation + update it feeds (both
    // stay Prisma / 'attributes.writes' on both
    // paths; no transaction split). Probe narrows
    // full row to id (existence only consumed;
    // pinned read-width). Context-less stays Prisma;
    // enabled-but-unwired throws before any probe.
    // See attributes-update-existence-drizzle.repository.ts.
    const existence = selectAttributesUpdateExistence(
      this.flags,
      this.updateExistenceRepo,
    );
    // Packet66-G shadow (OFF): 404 id-gate dual-read
    // compare only (id-only shape; Prisma probe
    // narrowed to the consumed id); swatchFit
    // validation + update never dual-executed.
    const tenantId = getTenantContext()?.tenantId;
    const repo = this.updateExistenceRepo;
    const prismaLeg = () =>
      this.prisma.attribute.findFirst({
        where: { id },
        select: { id: true },
      });
    const attr = existence
      ? await existence.repository.findAttributeId(existence.tenantId, id)
      : ((await shadowReadOrNull(
          this.shadow,
          'attributes.update-existence',
          tenantId,
          prismaLeg,
          repo && tenantId ? () => repo.findAttributeId(tenantId, id) : null,
        )) ?? (await prismaLeg()));
    if (!attr) throw new NotFoundException('Attribute not found');
    if (
      dto.swatchFit !== undefined &&
      !['cover', 'contain'].includes(dto.swatchFit)
    ) {
      throw new BadRequestException('swatchFit must be cover or contain');
    }
    return this.prisma.attribute.update({ where: { id }, data: dto });
  }

  async remove(id: string) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      await drizzle.repository.remove(drizzle.tenantId, id);
      return { message: 'Attribute deleted' };
    }
    await this.prisma.attribute.delete({ where: { id } });
    return { message: 'Attribute deleted' };
  }

  async addValue(attributeId: string, dto: CreateAttributeValueDto) {
    const drizzle = this.drizzleWrite();
    try {
      if (drizzle) {
        return await drizzle.repository.addValue(
          drizzle.tenantId,
          attributeId,
          {
            value: dto.value,
            hexCode: dto.hexCode || nameToHex(dto.value),
            image: dto.image || null,
            sortOrder: dto.sortOrder ?? 0,
          },
        );
      }
      // Packet63-B dual-path ('attributes.add-value-existence',
      // flag OFF = exact Prisma probes below): the attribute
      // 404 + duplicate-value 409 existence gates only,
      // standalone before the value create they feed (create
      // stays Prisma / 'attributes.writes' on both paths; no
      // transaction split — sequential standalone probes, one
      // read-only tx each). Duplicate probe narrows full row
      // to id (existence only consumed; pinned read-width).
      // Context-less stays Prisma; enabled-but-unwired throws
      // before any probe. See
      // attributes-add-value-existence-drizzle.repository.ts.
      const existence = selectAttributesAddValueExistence(
        this.flags,
        this.addValueExistenceRepo,
      );
      // Packet64-G shadow (OFF): 404+409 id-gate dual-read
      // compare only, sequential per probe (id-only compare
      // shape; exact Prisma probe calls unchanged); the
      // value create is never dual-executed.
      const tenantId = getTenantContext()?.tenantId;
      const repo = this.addValueExistenceRepo;
      const attrPrismaLeg = () =>
        this.prisma.attribute.findFirst({
          where: { id: attributeId },
          select: { id: true },
        });
      const attr = existence
        ? await existence.repository.findAttributeId(
            existence.tenantId,
            attributeId,
          )
        : ((await shadowReadOrNull(
            this.shadow,
            'attributes.add-value-existence',
            tenantId,
            attrPrismaLeg,
            repo && tenantId
              ? () => repo.findAttributeId(tenantId, attributeId)
              : null,
          )) ?? (await attrPrismaLeg()));
      if (!attr) throw new NotFoundException('Attribute not found');

      const valuePrismaLeg = async () => {
        const row = await this.prisma.attributeValue.findFirst({
          where: { attributeId, value: dto.value },
        });
        return row ? { id: row.id } : null;
      };
      const existing = existence
        ? await existence.repository.findValueId(
            existence.tenantId,
            attributeId,
            dto.value,
          )
        : ((await shadowReadOrNull(
            this.shadow,
            'attributes.add-value-existence',
            tenantId,
            valuePrismaLeg,
            repo && tenantId
              ? () => repo.findValueId(tenantId, attributeId, dto.value)
              : null,
          )) ?? (await valuePrismaLeg()));
      if (existing)
        throw new ConflictException('Value already exists for this attribute');

      return await this.prisma.attributeValue.create({
        data: {
          value: dto.value,
          hexCode: dto.hexCode || nameToHex(dto.value),
          image: dto.image || null,
          sortOrder: dto.sortOrder ?? 0,
          attributeId,
        },
      });
    } catch (err) {
      // Concurrent addValue won the (tenantId, attributeId, value)
      // unique — same conflict the pre-check reports, never a raw P2002.
      if ((err as { code?: string })?.code === 'P2002') {
        throw new ConflictException('Value already exists for this attribute');
      }
      throw err;
    }
  }

  async updateValue(valueId: string, dto: UpdateAttributeValueDto) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      return drizzle.repository.updateValue(drizzle.tenantId, valueId, {
        ...(dto.hexCode !== undefined ? { hexCode: dto.hexCode } : {}),
        ...(dto.image !== undefined ? { image: dto.image || null } : {}),
      });
    }
    // Packet65-B dual-path (same closure as update()
    // above): the value 404 existence gate only,
    // standalone before the value update it feeds
    // (update stays Prisma / 'attributes.writes' on
    // both paths). Probe narrows full row to id
    // (pinned read-width). Context-less stays
    // Prisma; enabled-but-unwired throws first.
    const existence = selectAttributesUpdateExistence(
      this.flags,
      this.updateExistenceRepo,
    );
    // Packet66-G shadow (OFF): value 404 id-gate
    // dual-read compare only; value update never
    // dual-executed.
    const tenantId = getTenantContext()?.tenantId;
    const repo = this.updateExistenceRepo;
    const prismaLeg = () =>
      this.prisma.attributeValue.findFirst({
        where: { id: valueId },
        select: { id: true },
      });
    const existing = existence
      ? await existence.repository.findValueId(existence.tenantId, valueId)
      : ((await shadowReadOrNull(
          this.shadow,
          'attributes.update-existence',
          tenantId,
          prismaLeg,
          repo && tenantId
            ? () => repo.findValueId(tenantId, valueId)
            : null,
        )) ?? (await prismaLeg()));
    if (!existing) throw new NotFoundException('Attribute value not found');
    return this.prisma.attributeValue.update({
      where: { id: valueId },
      data: {
        ...(dto.hexCode !== undefined ? { hexCode: dto.hexCode } : {}),
        ...(dto.image !== undefined ? { image: dto.image || null } : {}),
      },
    });
  }

  async removeValue(valueId: string) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      await drizzle.repository.removeValue(drizzle.tenantId, valueId);
      return { message: 'Value deleted' };
    }
    await this.prisma.attributeValue.delete({ where: { id: valueId } });
    return { message: 'Value deleted' };
  }
}
