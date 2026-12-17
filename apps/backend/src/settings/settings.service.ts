import { Inject, Injectable, Optional } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import {
  CLOSURE_FLAGS,
  type ClosureFlagsService,
  type ClosureKey,
} from '../database/flags';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';
import { SettingsDrizzleRepository } from './settings-drizzle.repository';
import { UpdateProfileDto } from './dto/update-profile.dto';
import { UpdateAccountDto } from './dto/update-account.dto';
import { UpdateAppearanceDto } from './dto/update-appearance.dto';
import { UpdateNotificationsDto } from './dto/update-notifications.dto';
import { UpdateDisplayDto } from './dto/update-display.dto';

@Injectable()
export class SettingsService {
  private readonly drizzleWrites?: SettingsDrizzleRepository;

  /**
   * DatabaseService and ClosureFlagsService are optional so existing
   * tests and any boot without those modules keep working on the
   * Prisma path (fail-to-Prisma). SettingsModule imports both;
   * construction never connects (lazy pool), so flag-off boot is
   * unchanged.
   */
  constructor(
    private readonly prisma: PrismaService,
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
  ) {
    this.drizzleWrites = database
      ? new SettingsDrizzleRepository(database)
      : undefined;
  }

  /**
   * Dual-path write selection (T2-prep write spike): the closure-flag
   * system is the only enable path — 'settings.writes' via
   * DRIZZLE_CLOSURES / DRIZZLE_CLOSURE_SETTINGS_WRITES (+ optional
   * tenant cohort), gated by the DRIZZLE_DATABASE_ENABLED master
   * switch. Anything else — flags unwired, default off, master off,
   * cohort mismatch — is the Prisma path. Rollback is flipping the
   * closure flag off.
   *
   * The updateDisplay upsert and (packet21-D) the four preference
   * upserts (profile/account/appearance/notifications) are
   * converted; getSettings' create-if-missing leg and all reads
   * stay on Prisma. The cohort check uses
   * the tenant from request context when one is present (cohort
   * configured + no tenant = off, per closure-flag semantics);
   * requireTenantId() runs only once Drizzle is selected, for the
   * query itself, so the Prisma path never gains a tenant-context
   * requirement it did not have. Enabled but no DatabaseService
   * wired is a misconfiguration and throws — silently serving Prisma
   * would mask it, and a Drizzle error likewise surfaces instead of
   * falling back.
   */
  private drizzleWrite(): {
    repository: SettingsDrizzleRepository;
    tenantId: string;
  } | null {
    const tenantId = getTenantContext()?.tenantId;
    if (!this.flags?.isClosureEnabled('settings.writes', tenantId)) {
      return null;
    }
    if (!this.drizzleWrites) {
      throw new Error(
        'Closure "settings.writes" is enabled but DatabaseService ' +
          'is not wired into SettingsModule; refusing to silently ' +
          'fall back to Prisma',
      );
    }
    return { repository: this.drizzleWrites, tenantId: requireTenantId() };
  }

  /** Packet27-A dual-path read selection ('settings.reads', flag OFF). */
  private drizzleRead(): {
    repository: SettingsDrizzleRepository;
    tenantId: string;
  } | null {
    const tenantId = getTenantContext()?.tenantId;
    if (
      !this.flags?.isClosureEnabled('settings.reads' as ClosureKey, tenantId)
    ) {
      return null;
    }
    if (!this.drizzleWrites) {
      throw new Error(
        'Closure "settings.reads" is enabled but DatabaseService ' +
          'is not wired into SettingsModule; refusing to silently ' +
          'fall back to Prisma',
      );
    }
    return { repository: this.drizzleWrites, tenantId: requireTenantId() };
  }

  async getSettings(userId: string) {
    const drizzle = this.drizzleRead();
    const legs = drizzle
      ? await drizzle.repository.getSettingsLegs(drizzle.tenantId, userId)
      : null;
    let settings = legs
      ? legs.settings
      : await this.prisma.userSettings.findFirst({
          where: { userId },
        });

    if (!settings) {
      settings = await this.prisma.userSettings.create({
        data: { userId },
      });
    }

    // R-PROFILE: the UserSettings row is created EMPTY on first access, so
    // username/email read as null until the operator saves the form once —
    // the Profile tab rendered empty fields for every fresh account. Fall
    // back to the account's own UserProfile record (username/email are
    // required there), so the form shows the operator's real identity.
    // An explicitly saved UserSettings value still wins. Bio has no
    // account-level source and stays empty until set.
    const account = legs
      ? legs.account
      : await this.prisma.userProfile.findFirst({
          where: { id: userId },
          select: { username: true, email: true },
        });

    return {
      profile: {
        username: settings.username ?? account?.username ?? null,
        email: settings.email ?? account?.email ?? null,
        bio: settings.bio,
        urls: settings.urls ? JSON.parse(settings.urls) : [],
      },
      account: {
        name: settings.accountName,
        dob: settings.accountDob,
        language: settings.accountLanguage,
      },
      appearance: {
        theme: settings.theme,
        font: settings.font,
      },
      notifications: {
        type: settings.notificationType,
        mobile: settings.notificationMobile,
        communication_emails: settings.notificationCommunicationEmail,
        social_emails: settings.notificationSocialEmail,
        marketing_emails: settings.notificationMarketingEmail,
        security_emails: settings.notificationSecurityEmail,
      },
      display: {
        items: settings.displayItems ? JSON.parse(settings.displayItems) : [],
      },
    };
  }

  async updateProfile(userId: string, dto: UpdateProfileDto) {
    const data: any = {};
    if (dto.username !== undefined) data.username = dto.username;
    if (dto.email !== undefined) data.email = dto.email;
    if (dto.bio !== undefined) data.bio = dto.bio;
    if (dto.urls !== undefined) data.urls = JSON.stringify(dto.urls);

    const drizzle = this.drizzleWrite();
    if (drizzle) {
      await drizzle.repository.upsertPreferences(
        drizzle.tenantId,
        userId,
        data,
      );
    } else {
      await this.prisma.userSettings.upsert({
        where: { userId },
        create: { userId, ...data },
        update: data,
      });
    }

    return this.getSettings(userId);
  }

  async updateAccount(userId: string, dto: UpdateAccountDto) {
    const data: any = {};
    if (dto.name !== undefined) data.accountName = dto.name;
    if (dto.dob !== undefined) data.accountDob = dto.dob;
    if (dto.language !== undefined) data.accountLanguage = dto.language;

    const drizzle = this.drizzleWrite();
    if (drizzle) {
      await drizzle.repository.upsertPreferences(
        drizzle.tenantId,
        userId,
        data,
      );
    } else {
      await this.prisma.userSettings.upsert({
        where: { userId },
        create: { userId, ...data },
        update: data,
      });
    }

    return this.getSettings(userId);
  }

  async updateAppearance(userId: string, dto: UpdateAppearanceDto) {
    const data: any = {};
    if (dto.theme !== undefined) data.theme = dto.theme;
    if (dto.font !== undefined) data.font = dto.font;

    const drizzle = this.drizzleWrite();
    if (drizzle) {
      await drizzle.repository.upsertPreferences(
        drizzle.tenantId,
        userId,
        data,
      );
    } else {
      await this.prisma.userSettings.upsert({
        where: { userId },
        create: { userId, ...data },
        update: data,
      });
    }

    return this.getSettings(userId);
  }

  async updateNotifications(userId: string, dto: UpdateNotificationsDto) {
    const data: any = {};
    if (dto.type !== undefined) data.notificationType = dto.type;
    if (dto.mobile !== undefined) data.notificationMobile = dto.mobile;
    if (dto.communication_emails !== undefined)
      data.notificationCommunicationEmail = dto.communication_emails;
    if (dto.social_emails !== undefined)
      data.notificationSocialEmail = dto.social_emails;
    if (dto.marketing_emails !== undefined)
      data.notificationMarketingEmail = dto.marketing_emails;
    if (dto.security_emails !== undefined)
      data.notificationSecurityEmail = dto.security_emails;

    const drizzle = this.drizzleWrite();
    if (drizzle) {
      await drizzle.repository.upsertPreferences(
        drizzle.tenantId,
        userId,
        data,
      );
    } else {
      await this.prisma.userSettings.upsert({
        where: { userId },
        create: { userId, ...data },
        update: data,
      });
    }

    return this.getSettings(userId);
  }

  async updateDisplay(userId: string, dto: UpdateDisplayDto) {
    // JSON.stringify(undefined) is undefined: Prisma strips it
    // (insert NULL / update untouched, @updatedAt still bumps). The
    // Drizzle repository reproduces exactly that (see its file doc).
    const displayItems =
      dto.items === undefined ? undefined : JSON.stringify(dto.items);

    const drizzle = this.drizzleWrite();
    if (drizzle) {
      await drizzle.repository.upsertDisplay(
        drizzle.tenantId,
        userId,
        displayItems,
      );
    } else {
      await this.prisma.userSettings.upsert({
        where: { userId },
        create: { userId, displayItems },
        update: { displayItems },
      });
    }

    return this.getSettings(userId);
  }
}
