import {
  getTenantContext,
  tenantCompound,
} from '../tenancy/tenant-context';
import {
  SHADOW_COMPARE,
  shadowReadOrNull,
  type ShadowCompareService,
} from '../database/shadow';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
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

/**
 * Masked placeholder returned instead of a decrypted client secret.
 * The admin edit form shows this value and saves on blur, so upsert()
 * treats the mask as "unchanged" and never persists it.
 */
export const MASKED_CLIENT_SECRET = '\u2022'.repeat(8);

// Pre-fix fallback key. DECRYPT-ONLY: rows written before APP_ENCRYPTION_KEY
// was wired up may be encrypted under it. Never used to encrypt new data.
const LEGACY_FALLBACK_KEY = 'default-dev-key-change-in-production-1234';

const scryptCache = new Map<string, Buffer>();
function scryptKey(raw: string): Buffer {
  let key = scryptCache.get(raw);
  if (!key) {
    key = crypto.scryptSync(raw, 'salt', 32);
    scryptCache.set(raw, key);
  }
  return key;
}

function hexKey(raw: string | undefined): Buffer | null {
  const value = raw?.trim();
  return value && /^[0-9a-fA-F]{64}$/.test(value)
    ? Buffer.from(value, 'hex')
    : null;
}

let devEphemeralKey: Buffer | null = null;

/**
 * Key for NEW ciphertext. Canonical APP_ENCRYPTION_KEY (64 hex, same
 * material/format as EncryptionService; the key provisioner guarantees it
 * by request time), then LICENSE_ENCRYPTION_KEY, then the legacy
 * ENCRYPTION_KEY alias (scrypt-derived, as before). No hardcoded fallback:
 * production fails loud; development gets an ephemeral random key so local
 * round-trips work without a known key ever encrypting real data.
 */
function getEncryptionKey(): Buffer {
  const canonical =
    hexKey(process.env.APP_ENCRYPTION_KEY) ??
    hexKey(process.env.LICENSE_ENCRYPTION_KEY);
  if (canonical) return canonical;
  if (process.env.APP_ENCRYPTION_KEY?.trim()) {
    throw new Error(
      'APP_ENCRYPTION_KEY must be 64 hex characters (32 bytes). ' +
        'Generate one with `openssl rand -hex 32`.',
    );
  }
  if (process.env.ENCRYPTION_KEY?.trim()) {
    return scryptKey(process.env.ENCRYPTION_KEY);
  }
  if (process.env.NODE_ENV === 'production') {
    throw new Error(
      'APP_ENCRYPTION_KEY is not set; refusing to encrypt OAuth client ' +
        'secrets with a fallback key. Set APP_ENCRYPTION_KEY (64 hex) ' +
        'in the environment.',
    );
  }
  if (!devEphemeralKey) {
    devEphemeralKey = crypto.randomBytes(32);
    // eslint-disable-next-line no-console
    console.warn(
      '[AuthSettings] No APP_ENCRYPTION_KEY/ENCRYPTION_KEY set; using an ' +
        'ephemeral dev-only key (stored secrets will not survive restart).',
    );
  }
  return devEphemeralKey;
}

/**
 * Every key old ciphertext might be under, newest first: canonical hex,
 * scrypt derivations of each configured name (the pre-fix code scrypt-ed
 * ENCRYPTION_KEY), and finally the pre-fix hardcoded fallback
 * (decrypt-only, so legacy rows stay readable and are re-encrypted under
 * the configured key on next save).
 */
function getDecryptionKeys(): Buffer[] {
  const keys: Buffer[] = [];
  const push = (key: Buffer | null) => {
    if (key && !keys.some((k) => k.equals(key))) keys.push(key);
  };
  push(hexKey(process.env.APP_ENCRYPTION_KEY));
  push(hexKey(process.env.LICENSE_ENCRYPTION_KEY));
  for (const raw of [
    process.env.ENCRYPTION_KEY,
    process.env.APP_ENCRYPTION_KEY,
    process.env.LICENSE_ENCRYPTION_KEY,
  ]) {
    if (raw?.trim()) push(scryptKey(raw));
  }
  push(scryptKey(LEGACY_FALLBACK_KEY));
  if (devEphemeralKey) push(devEphemeralKey);
  return keys;
}

@Injectable()
export class AuthSettingsService {
  private readonly logger = new Logger(AuthSettingsService.name);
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
      clientId: s.clientId ? this.decrypt(s.clientId) : '',
      // Never return the decrypted secret to the list/edit UI; the mask
      // means "a secret is stored" and upsert() ignores it on save.
      clientSecret: s.clientSecret ? MASKED_CLIENT_SECRET : '',
      hasClientSecret: Boolean(s.clientSecret),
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
    if (
      data.clientSecret !== undefined &&
      data.clientSecret !== MASKED_CLIENT_SECRET
    )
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
    const parts = encryptedText.split(':');
    if (parts.length === 3) {
      const [ivHex, tagHex, encrypted] = parts;
      for (const key of getDecryptionKeys()) {
        try {
          const decipher = crypto.createDecipheriv(
            ALGORITHM,
            key,
            Buffer.from(ivHex, 'hex'),
          );
          decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
          let decrypted = decipher.update(encrypted, 'hex', 'utf8');
          decrypted += decipher.final('utf8');
          return decrypted;
        } catch {
          // Try the next candidate key (legacy rows).
        }
      }
    }
    // Never hand ciphertext back as if it were plaintext: the edit form
    // would display it and a blur-save would persist it as the secret.
    this.logger.error(
      'Failed to decrypt a stored auth-settings credential with any ' +
        'configured or legacy key; returning empty. Re-enter the ' +
        'credential in auth settings to repair it.',
    );
    return '';
  }
}
