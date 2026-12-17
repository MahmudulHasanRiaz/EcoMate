import {
  Inject,
  Injectable,
  NotFoundException,
  ConflictException,
  BadRequestException,
  Optional,
} from '@nestjs/common';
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
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';
import { AccountsDrizzleRepository } from './accounts-drizzle.repository';

@Injectable()
export class AccountsService {
  private readonly drizzleReads?: AccountsDrizzleRepository;

  constructor(
    private prisma: PrismaService,
    // Optional (appended last) so existing tests/boot without the
    // database modules keep working on Prisma (fail-to-Prisma);
    // construction never connects (lazy pool).
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
  ) {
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
   * (findAll/findOne/getChartOfAccounts); create/update/remove
   * stay Prisma pinned incl. their pre-reads and the findOne
   * load inside update/remove (prismaFindOne below). Enabled
   * but unwired throws rather than silently serving Prisma.
   * The ClosureKey cast is pending the registry entry (parent
   * packet integrates registry + env pass-throughs; do not
   * enable before then).
   */
  private drizzleRead(): {
    repository: AccountsDrizzleRepository;
    tenantId: string;
  } | null {
    const tenantId = getTenantContext()?.tenantId;
    if (
      !this.flags?.isClosureEnabled(
        'accounts.reads' as ClosureKey,
        tenantId,
      )
    ) {
      return null;
    }
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "accounts.reads" is enabled but ' +
          'DatabaseService is not wired into AccountsModule; ' +
          'refusing to silently fall back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  async create(dto: CreateAccountDto, userId?: string) {
    const existing = await this.prisma.account.findFirst({
      where: { code: dto.code },
    });
    if (existing)
      throw new ConflictException(
        `Account with code ${dto.code} already exists`,
      );

    if (dto.parentId) {
      const parent = await this.prisma.account.findFirst({
        where: { id: dto.parentId },
      });
      if (!parent)
        throw new NotFoundException(
          `Parent account with ID ${dto.parentId} not found`,
        );
      if (!parent.isGroup)
        throw new BadRequestException('Parent account must be a group account');
    }

    return this.prisma.account.create({
      data: { ...dto, createdBy: userId },
      include: { children: true },
    });
  }

  async findAll(type?: string) {
    const drizzle = this.drizzleRead();
    if (drizzle) {
      return drizzle.repository.findAll(drizzle.tenantId, type);
    }
    const where: any = {};
    if (type) where.type = type;

    return this.prisma.account.findMany({
      where,
      include: { children: true },
      orderBy: { code: 'asc' },
    });
  }

  async findOne(id: string) {
    const drizzle = this.drizzleRead();
    if (drizzle) {
      const account = await drizzle.repository.findOne(
        drizzle.tenantId,
        id,
      );
      if (!account)
        throw new NotFoundException(`Account with ID ${id} not found`);
      return account;
    }
    return this.prismaFindOne(id);
  }

  /**
   * Prisma-only findOne for the update/remove write closures:
   * their load must stay on the same pool as the write, never
   * split onto the Drizzle read path when the flag is on.
   */
  private async prismaFindOne(id: string) {
    const account = await this.prisma.account.findFirst({
      where: { id },
      include: { children: true },
    });
    if (!account)
      throw new NotFoundException(`Account with ID ${id} not found`);
    return account;
  }

  async update(id: string, dto: UpdateAccountDto) {
    const account = await this.prismaFindOne(id);

    if (dto.code && dto.code !== account.code) {
      const existing = await this.prisma.account.findFirst({
        where: { code: dto.code },
      });
      if (existing) {
        throw new ConflictException(
          `Account with code ${dto.code} already exists`,
        );
      }
    }

    if (dto.parentId !== undefined) {
      if (dto.parentId === id) {
        throw new BadRequestException('Account cannot be its own parent');
      }

      if (dto.parentId) {
        const parent = await this.prisma.account.findFirst({
          where: { id: dto.parentId },
        });
        if (!parent) {
          throw new NotFoundException(
            `Parent account with ID ${dto.parentId} not found`,
          );
        }
        if (!parent.isGroup) {
          throw new BadRequestException(
            'Parent account must be a group account',
          );
        }

        let currentId: string | null = dto.parentId;
        while (currentId) {
          if (currentId === id) {
            throw new BadRequestException(
              'Cannot set parent to a descendant account (cycle detected)',
            );
          }
          const ancestor = await this.prisma.account.findFirst({
            where: { id: currentId },
            select: { parentId: true },
          });
          currentId = ancestor?.parentId ?? null;
        }
      }
    }

    return this.prisma.account.update({
      where: { id },
      data: dto,
      include: { children: true },
    });
  }

  async remove(id: string) {
    const account = await this.prismaFindOne(id);
    // D6 (standard accounting practice): system accounts are never
    // deleted — deactivate them instead so history and mappings survive.
    if ((account as any).isSystem) {
      throw new BadRequestException(
        'System accounts cannot be deleted. Deactivate the account instead.',
      );
    }
    if (account.children && account.children.length > 0) {
      throw new BadRequestException('Cannot delete account with children');
    }
    // A manual account is deletable only while completely unused: no
    // journal lines reference it and no gateway settles into it.
    const journalLines = await this.prisma.journalEntryLine.count({
      where: { accountId: id },
    });
    if (journalLines > 0) {
      throw new BadRequestException(
        'Account has journal entries and cannot be deleted. Deactivate it instead.',
      );
    }
    const mappedGateways = await this.prisma.paymentGateway.count({
      where: { accountId: id },
    });
    if (mappedGateways > 0) {
      throw new BadRequestException(
        'Account is a gateway settlement account. Change the gateway mapping first.',
      );
    }
    return this.prisma.account.delete({ where: { id } });
  }

  async getChartOfAccounts() {
    const drizzle = this.drizzleRead();
    const allAccounts: any[] = drizzle
      ? await drizzle.repository.findAllForChart(drizzle.tenantId)
      : await this.prisma.account.findMany({
          orderBy: [{ type: 'asc' }, { code: 'asc' }],
        });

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
