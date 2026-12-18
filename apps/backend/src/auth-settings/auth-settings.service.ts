import {
  getTenantContext,
  tenantCompound,
} from '../tenancy/tenant-context';
import {
  SHADOW_COMPARE,
  shadowReadOrNull,
  type ShadowCompareService,
} from '../database/shadow';
import { Inject, Injectable, Optional } from '@nestjs/common';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import { CLOSURE_FLAGS, type ClosureFlagsService } from '../database/flags';
import {
  AuthSettingsDrizzleRepository,
  authSettingsSecret,
} from './auth-settings-drizzle.repository';
import { PrismaService } from '../prisma/prisma.service';
import * as crypto from 'crypto';

const ALGORITHM = 'aes-256-gcm';

function getEncryptionKey(): Buffer {
  const key =
    process.env.ENCRYPTION_KEY || 'default-dev-key-change-in-production-1234';
  return crypto.scryptSync(key, 'salt', 32);
}

@Injectable()
export class AuthSettingsService {
  constructor(
    private prisma: PrismaService,
    // Packet32-E dual-path ('auth-settings.secret', flag OFF).
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private readonly flags?: ClosureFlagsService,
    // Packet66-G shadow (OFF): presence-list dual-read.
    @Optional()
    @Inject(SHADOW_COMPARE)
    private readonly shadow?: ShadowCompareService,
  ) {
    this.drizzle = database
      ? new AuthSettingsDrizzleRepository(database)
      : undefined;
  }

  private readonly drizzle?: AuthSettingsDrizzleRepository;

  async findAll() {
    const drizzle = authSettingsSecret(this.flags, this.drizzle);
    if (!drizzle) {
      // Packet66-G shadow (OFF): presence-list dual-read
      // compare only. Prisma leg projects ciphertext to
      // presence booleans before compare (values
      // discarded, never compared/logged), sorted to
      // the SQL order; the decrypted live list below
      // runs exactly once and decrypt/upsert are never
      // dual-executed. OFF = no probe query.
      const prismaLeg = async () => {
        const rows = await this.prisma.authSettings.findMany({
          select: {
            providerName: true,
            isEnabled: true,
            clientId: true,
            clientSecret: true,
          },
        });
        return rows
          .map((r) => ({
            providerName: r.providerName,
            isEnabled: r.isEnabled,
            hasClientId: Boolean(r.clientId),
            hasClientSecret: Boolean(r.clientSecret),
          }))
          .sort((a, b) => a.providerName.localeCompare(b.providerName));
      };
      const tenantId = getTenantContext()?.tenantId;
      const repo = this.drizzle;
      await shadowReadOrNull(
        this.shadow,
        'auth-settings.secret',
        tenantId,
        prismaLeg,
        repo && tenantId ? () => repo.listPresence(tenantId) : null,
      );
    }
    const settings = drizzle
      ? await drizzle.repository.listSettings(drizzle.tenantId)
      : await this.prisma.authSettings.findMany();
    return settings.map((s) => ({
      ...s,
      clientId: this.decrypt(s.clientId),
      clientSecret: s.clientSecret ? this.decrypt(s.clientSecret) : '',
    }));
  }

  async upsert(
    providerName: string,
    data: { isEnabled?: boolean; clientId?: string; clientSecret?: string },
  ) {
    const updateData: any = {};
    if (data.isEnabled !== undefined) updateData.isEnabled = data.isEnabled;
    if (data.clientId !== undefined)
      updateData.clientId = this.encrypt(data.clientId);
    if (data.clientSecret !== undefined)
      updateData.clientSecret = this.encrypt(data.clientSecret);

    const drizzle = authSettingsSecret(this.flags, this.drizzle);
    if (drizzle) {
      return drizzle.repository.upsertSetting(
        drizzle.tenantId,
        providerName,
        updateData,
      );
    }
    return this.prisma.authSettings.upsert({
      where: { tenantId_providerName: tenantCompound({  providerName  }) },
      create: { providerName, ...updateData },
      update: updateData,
    });
  }

  private encrypt(text: string): string {
    const key = getEncryptionKey();
    const iv = crypto.randomBytes(16);
    const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
    let encrypted = cipher.update(text, 'utf8', 'hex');
    encrypted += cipher.final('hex');
    const authTag = cipher.getAuthTag().toString('hex');
    return `${iv.toString('hex')}:${authTag}:${encrypted}`;
  }

  private decrypt(encryptedText: string): string {
    try {
      const key = getEncryptionKey();
      const parts = encryptedText.split(':');
      const iv = Buffer.from(parts[0], 'hex');
      const authTag = Buffer.from(parts[1], 'hex');
      const encrypted = parts[2];
      const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
      decipher.setAuthTag(authTag);
      let decrypted = decipher.update(encrypted, 'hex', 'utf8');
      decrypted += decipher.final('utf8');
      return decrypted;
    } catch {
      return encryptedText;
    }
  }
}
