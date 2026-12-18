// ── Courier Settlement settings + lazy system accounts.
//
// Reads SystemSetting with the same raw findUnique pattern the rest of the
// codebase uses (no dedicated settings service exists). System accounts are
// created lazily on first use, mirroring marketing-*.service.ts.

import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { AccountType } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import {
  SHADOW_COMPARE,
  shadowReadOrNull,
  type ShadowCompareService,
} from '../database/shadow';
import { getTenantContext } from '../tenancy/tenant-context';
import {
  CourierSettlementDrizzleRepository,
  courierSettlementDrizzleSettings,
} from './courier-settlement-drizzle.repository';
import {
  COURIER_CLEARING_ACCOUNT_CODE,
  COURIER_CLEARING_ACCOUNT_NAME,
  COURIER_CASH_ACCOUNT_CODE,
  COURIER_CASH_ACCOUNT_NAME,
  COURIER_EXPENSE_ACCOUNT_CODE,
  COURIER_EXPENSE_ACCOUNT_NAME,
  COURIER_VARIANCE_ACCOUNT_CODE,
  COURIER_VARIANCE_ACCOUNT_NAME,
  DEFAULT_ARITHMETIC_TOLERANCE,
  DEFAULT_REQUIRE_WARNING_ACK,
  DEFAULT_RESIDUAL_THRESHOLD,
  SETTING_ACCOUNTING_ENABLED,
  SETTING_ARITHMETIC_TOLERANCE,
  SETTING_DEFAULT_CASH_ACCOUNT,
  SETTING_REQUIRE_WARNING_ACK,
  SETTING_RESIDUAL_THRESHOLD,
} from './courier-settlement.constants';

@Injectable()
export class CourierSettlementSettingsService {
  private readonly logger = new Logger(CourierSettlementSettingsService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Optional() @Inject(DATABASE_SERVICE) private database?: DatabaseService,
    @Optional() @Inject(CLOSURE_FLAGS) private flags?: ClosureFlagsService,
    // Packet60-G shadow (OFF): raw setting read dual-read.
    @Optional()
    @Inject(SHADOW_COMPARE)
    private shadow?: ShadowCompareService,
  ) {}

  private async raw(key: string): Promise<string | null> {
    // Packet36-A 'courier-settlement.settings' (flag OFF = Prisma).
    const drizzle = courierSettlementDrizzleSettings(this.database, this.flags);
    if (drizzle) {
      return drizzle.repository.settingValue(drizzle.tenantId, key);
    }
    // Packet60-G shadow (OFF): raw setting value dual-read
    // compare on the Prisma path only; ensure-account
    // create-if-missing + finalize/accounting never
    // dual-executed.
    const prismaLeg = async (): Promise<string | null> => {
      const s = await this.prisma.systemSetting.findFirst({ where: { key } });
      return s?.value ?? null;
    };
    const tenantId = getTenantContext()?.tenantId;
    const database = this.database;
    return (
      (await shadowReadOrNull(
        this.shadow,
        'courier-settlement.settings',
        tenantId,
        prismaLeg,
        database && tenantId
          ? () =>
              new CourierSettlementDrizzleRepository(database).settingValue(
                tenantId,
                key,
              )
          : null,
      )) ?? (await prismaLeg())
    );
  }

  async isAccountingEnabled(): Promise<boolean> {
    try {
      return (await this.raw(SETTING_ACCOUNTING_ENABLED)) === 'true';
    } catch {
      return false;
    }
  }

  async requireWarningAck(): Promise<boolean> {
    const v = await this.raw(SETTING_REQUIRE_WARNING_ACK);
    return v == null ? DEFAULT_REQUIRE_WARNING_ACK : v === 'true';
  }

  async residualThreshold(): Promise<number> {
    const v = Number(await this.raw(SETTING_RESIDUAL_THRESHOLD));
    return Number.isFinite(v) && v > 0 ? v : DEFAULT_RESIDUAL_THRESHOLD;
  }

  async arithmeticTolerance(): Promise<number> {
    const v = Number(await this.raw(SETTING_ARITHMETIC_TOLERANCE));
    return Number.isFinite(v) && v >= 0 ? v : DEFAULT_ARITHMETIC_TOLERANCE;
  }

  /** Cash/bank account to use for the invoice's cash leg. Caller-supplied id wins. */
  async defaultCashAccountId(): Promise<string | null> {
    return this.raw(SETTING_DEFAULT_CASH_ACCOUNT);
  }

  async cashAccountId(): Promise<string> {
    const configured = await this.defaultCashAccountId();
    if (configured) {
      const drizzle = courierSettlementDrizzleSettings(
        this.database,
        this.flags,
      );
      const account = drizzle
        ? await drizzle.repository.accountById(drizzle.tenantId, configured)
        : await this.prisma.account.findFirst({ where: { id: configured } });
      if (account && !account.isGroup) return account.id;
    }
    return (await this.ensureAccount(
      COURIER_CASH_ACCOUNT_CODE,
      COURIER_CASH_ACCOUNT_NAME,
      AccountType.asset,
    )).id;
  }

  async expenseAccountId(): Promise<string> {
    return (await this.ensureAccount(
      COURIER_EXPENSE_ACCOUNT_CODE,
      COURIER_EXPENSE_ACCOUNT_NAME,
      AccountType.expense,
    )).id;
  }

  async clearingAccountId(): Promise<string> {
    return (await this.ensureAccount(
      COURIER_CLEARING_ACCOUNT_CODE,
      COURIER_CLEARING_ACCOUNT_NAME,
      AccountType.liability,
    )).id;
  }

  async varianceAccountId(): Promise<string> {
    return (await this.ensureAccount(
      COURIER_VARIANCE_ACCOUNT_CODE,
      COURIER_VARIANCE_ACCOUNT_NAME,
      AccountType.expense,
    )).id;
  }

  private async ensureAccount(code: string, name: string, type: AccountType) {
    const drizzle = courierSettlementDrizzleSettings(this.database, this.flags);
    if (drizzle) {
      const { account, created } = await drizzle.repository.ensureAccount(
        drizzle.tenantId,
        code,
        name,
        type,
      );
      if (created) {
        this.logger.log(
          `Created courier settlement account ${account.code} (${account.id})`,
        );
      }
      return account;
    }
    const existing = await this.prisma.account.findFirst({ where: { code } });
    if (existing) return existing;
    const created = await this.prisma.account.create({
      data: { code, name, type, isGroup: false },
    });
    this.logger.log(`Created courier settlement account ${created.code} (${created.id})`);
    return created;
  }
}