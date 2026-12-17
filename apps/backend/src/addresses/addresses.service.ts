import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';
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
import {
  SHADOW_COMPARE,
  shadowReadOrNull,
  type ShadowCompareService,
} from '../database/shadow';
import { AddressesDrizzleRepository } from './addresses-drizzle.repository';
import { CreateAddressDto } from './dto/create-address.dto';
import { UpdateAddressDto } from './dto/update-address.dto';

@Injectable()
export class AddressesService {
  private readonly drizzleReads?: AddressesDrizzleRepository;

  /**
   * DatabaseService and ClosureFlagsService are optional (appended
   * after the existing params) so existing tests and any boot
   * without those modules keep working on the Prisma path
   * (fail-to-Prisma). AddressesModule imports both; construction
   * never connects (lazy pool), so flag-off boot is unchanged.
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
      ? new AddressesDrizzleRepository(database)
      : undefined;
  }

  /**
   * Dual-path read selection (packet7, notifications pattern): the
   * closure-flag system is the only enable path —
   * 'addresses.reads' via DRIZZLE_CLOSURES /
   * DRIZZLE_CLOSURE_ADDRESSES_READS (+ optional tenant cohort),
   * gated by the DRIZZLE_DATABASE_ENABLED master switch. Anything
   * else — flags unwired, default off, master off, cohort mismatch
   * — is the Prisma path. Rollback is flipping the closure flag off.
   *
   * Scope is the user-scoped reads ONLY (findAll/findOne).
   * create/update/remove/setDefault stay on Prisma; update/remove/
   * setDefault only inherit the flipped findOne existence check
   * (coupons precedent), their writes never split across pools.
   * See addresses-drizzle.repository.ts header.
   *
   * The cohort check uses the tenant from request context when one
   * is present (cohort configured + no tenant = off, per
   * closure-flag semantics); requireTenantId() runs only once
   * Drizzle is selected, for the query itself, so the Prisma path
   * never gains a tenant-context requirement it did not have.
   * Enabled but no DatabaseService wired is a misconfiguration and
   * throws — silently serving Prisma would mask it, and a Drizzle
   * error likewise surfaces instead of falling back.
   *
   * The 'addresses.reads' registry entry + env companions land in
   * the packet7 integration packet (not touched here); defaults
   * off (fail-to-Prisma) until then.
   */
  private drizzleRead(): {
    repository: AddressesDrizzleRepository;
    tenantId: string;
  } | null {
    const tenantId = getTenantContext()?.tenantId;
    if (!this.flags?.isClosureEnabled('addresses.reads', tenantId)) {
      return null;
    }
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "addresses.reads" is enabled but DatabaseService ' +
          'is not wired into AddressesModule; refusing to silently ' +
          'fall back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  /**
   * Dual-path write selection (packet17-F, designations pattern):
   * 'addresses.writes' via DRIZZLE_CLOSURES / DRIZZLE_CLOSURE_ADDRESSES_WRITES
   * (+ cohort), gated by DRIZZLE_DATABASE_ENABLED. Default off =
   * Prisma; rollback is flipping the flag off. Registry + env
   * companions land in the packet17 integration packet
   * (coordinator-owned; ClosureKey cast goes away then).
   */
  private drizzleWrite(): {
    repository: AddressesDrizzleRepository;
    tenantId: string;
  } | null {
    if (!this.flags) return null;
    const tenantId = getTenantContext()?.tenantId;
    if (
      !this.flags.isClosureEnabled('addresses.writes' as ClosureKey, tenantId)
    ) {
      return null;
    }
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "addresses.writes" is enabled but DatabaseService ' +
          'is not wired into AddressesModule; refusing to silently ' +
          'fall back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  async findAll(userId: string) {
    const drizzle = this.drizzleRead();
    if (drizzle) {
      return drizzle.repository.findAll(drizzle.tenantId, userId);
    }
    // Packet44-G shadow dual-read (addresses.reads), OFF default;
    // address writes are never shadowed/dual-executed.
    const prismaRead = () =>
      this.prisma.address.findMany({
        where: { userId },
        orderBy: [{ isDefault: 'desc' }, { createdAt: 'desc' }],
      });
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    return (
      shadowReadOrNull(
        this.shadow,
        'addresses.reads',
        tenantId,
        prismaRead,
        repo && tenantId ? () => repo.findAll(tenantId, userId) : null,
      ) ?? prismaRead()
    );
  }

  async findOne(userId: string, id: string) {
    const drizzle = this.drizzleRead();
    const prismaRead = () =>
      this.prisma.address.findFirst({ where: { id, userId } });
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    const address = drizzle
      ? await drizzle.repository.findOne(drizzle.tenantId, userId, id)
      : await (shadowReadOrNull(
          this.shadow,
          'addresses.reads',
          tenantId,
          prismaRead,
          repo && tenantId ? () => repo.findOne(tenantId, userId, id) : null,
        ) ?? prismaRead());
    if (!address) throw new NotFoundException('Address not found');
    return address;
  }

  async create(userId: string, dto: CreateAddressDto) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      return drizzle.repository.create(drizzle.tenantId, userId, dto);
    }
    const count = await this.prisma.address.count({ where: { userId } });
    const isDefault = dto.isDefault ?? count === 0;
    if (isDefault) {
      await this.prisma.address.updateMany({
        where: { userId },
        data: { isDefault: false },
      });
    }
    return this.prisma.address.create({
      data: { ...dto, userId, isDefault },
    });
  }

  async update(userId: string, id: string, dto: UpdateAddressDto) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      return drizzle.repository.update(drizzle.tenantId, userId, id, dto);
    }
    await this.findOne(userId, id);
    if (dto.isDefault) {
      await this.prisma.address.updateMany({
        where: { userId, id: { not: id } },
        data: { isDefault: false },
      });
    }
    return this.prisma.address.update({
      where: { id },
      data: dto,
    });
  }

  async remove(userId: string, id: string) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      await drizzle.repository.remove(drizzle.tenantId, userId, id);
      return { message: 'Address deleted' };
    }
    await this.findOne(userId, id);
    await this.prisma.address.delete({ where: { id } });
    return { message: 'Address deleted' };
  }

  async setDefault(userId: string, id: string) {
    const drizzle = this.drizzleWrite();
    if (drizzle) {
      return drizzle.repository.setDefault(drizzle.tenantId, userId, id);
    }
    await this.findOne(userId, id);
    await this.prisma.address.updateMany({
      where: { userId },
      data: { isDefault: false },
    });
    return this.prisma.address.update({
      where: { id },
      data: { isDefault: true },
    });
  }
}
