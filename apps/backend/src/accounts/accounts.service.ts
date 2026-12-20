import { Inject, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { CreateAccountDto } from './dto/create-account.dto';
import { UpdateAccountDto } from './dto/update-account.dto';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import {
  CLOSURE_FLAGS,
  type ClosureFlagsService,
  type ClosureKey,
} from '../database/flags';
import { SHADOW_COMPARE, type ShadowCompareService } from '../database/shadow';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';
import { AccountsDrizzleRepository } from './accounts-drizzle.repository';
import {
  laneDPinned,
  type LaneDPinnedClient,
} from '../common/lane-d-pinned-drizzle.repository';

@Injectable()
export class AccountsService {
  private readonly drizzleReads?: AccountsDrizzleRepository;

  private readonly db: LaneDPinnedClient;

  constructor(
    private prisma: PrismaService,
    // Optional (appended last) so existing tests/boot without the
    // database modules keep working on Prisma (fail-to-Prisma);
    // construction never connects (lazy pool).
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
    @Optional()
    @Inject(SHADOW_COMPARE)
    private shadow?: ShadowCompareService,
  ) {

    this.db = laneDPinned(database, prisma);
    this.drizzleReads = database
      ? new AccountsDrizzleRepository(database)
      : undefined;
  }

  /**
   * Dual-path read selection (packet16-E, hr-schedule pattern):
   * 'accounts.reads' via DRIZZLE_CLOSURES /
   * DRIZZLE_CLOSURE_ACCOUNTS_READS (+ cohort), gated by
   * DRIZZLE_DATABASE_ENABLED. Anything else is Prisma; rollback
   * is flipping the flag off. Pure reads only
   * (findAll/findOne/getChartOfAccounts); writes select via
   * drizzleWrite below. Enabled but unwired throws rather
   * than silently serving Prisma. The ClosureKey cast is
   * pending the registry entry (parent packet integrates
   * registry + env pass-throughs; do not enable before then).
   */
  private drizzleRead(): {
    repository: AccountsDrizzleRepository;
    tenantId: string;
  } {
    const tenantId = getTenantContext()?.tenantId;
    
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "accounts.reads" is enabled but ' +
          'DatabaseService is not wired into AccountsModule; ' +
          'refusing to silently fall back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  /**
   * Dual-path write selection (packet20b): 'accounts.writes'
   * via DRIZZLE_CLOSURES / DRIZZLE_CLOSURE_ACCOUNTS_WRITES
   * (+ optional _TENANTS cohort), gated by
   * DRIZZLE_DATABASE_ENABLED. Default off = Prisma; rollback
   * is flipping the flag off. create/update/remove each run
   * as ONE Drizzle tx folding every pre-check (repository);
   * with writes off, update/remove keep the Prisma-only
   * loader (prismaFindOne) so a write never splits pools.
   * Registry entry + env companions land in the parent
   * integration packet (not touched here; the ClosureKey
   * cast goes away then) — until registered, production
   * warns + fails to Prisma and dev/test throw on the
   * unknown key. Flags-unwired short-circuits before tenant
   * context is touched.
   */
  private drizzleWrite(): {
    repository: AccountsDrizzleRepository;
    tenantId: string;
  } {
    
    const tenantId = getTenantContext()?.tenantId;
    
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "accounts.writes" is enabled but ' +
          'DatabaseService is not wired into AccountsModule; ' +
          'refusing to silently fall back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  async create(dto: CreateAccountDto, userId?: string) {
    const drizzle = this.drizzleWrite();
    {
      return drizzle.repository.createAccount(drizzle.tenantId, dto, userId);
    }
  }

  async findAll(type?: string) {
    const drizzle = this.drizzleRead();
    {
      return drizzle.repository.findAll(drizzle.tenantId, type);
    }
  }

  async findOne(id: string) {
    const drizzle = this.drizzleRead();
    {
      const account = await drizzle.repository.findOne(drizzle.tenantId, id);
      if (!account)
        throw new NotFoundException(`Account with ID ${id} not found`);
      return account;
    }
  }

  /**
   * Prisma-only findOne for the update/remove write closures:
   * their load must stay on the same pool as the write, never
   * split onto the Drizzle read path when the flag is on.
   */
  private async prismaFindOne(id: string) {
    const account = await this.db.account.findFirst({
      where: { id },
      include: { children: true },
    });
    if (!account)
      throw new NotFoundException(`Account with ID ${id} not found`);
    return account;
  }

  async update(id: string, dto: UpdateAccountDto) {
    const drizzle = this.drizzleWrite();
    {
      return drizzle.repository.updateAccount(drizzle.tenantId, id, dto);
    }
  }

  async remove(id: string) {
    const drizzle = this.drizzleWrite();
    {
      return drizzle.repository.removeAccount(drizzle.tenantId, id);
    }
  }

  async getChartOfAccounts() {
    const drizzle = this.drizzleRead();
    
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    const allAccounts: any[] = (await drizzle.repository.findAllForChart(drizzle.tenantId));

    const map = new Map<string, any>();
    const roots: any[] = [];

    for (const acc of allAccounts) {
      map.set(acc.id, { ...acc, children: [] });
    }

    for (const acc of allAccounts) {
      const node = map.get(acc.id)!;
      if (acc.parentId && map.has(acc.parentId)) {
        map.get(acc.parentId)!.children.push(node);
      } else if (!acc.parentId) {
        roots.push(node);
      }
    }

    return roots;
  }
}
