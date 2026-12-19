import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { createHash, randomBytes, timingSafeEqual } from 'crypto';
import { AuditService } from '../common/audit.service';
import { EncryptionService } from '../common/encryption.service';
import { RedisRateLimitService } from '../common/rate-limit/redis-rate-limit.service';
import {
  ClosureFlagsService,
  InjectClosureFlags,
  InjectPlatformDatabase,
  PLATFORM_PURPOSES,
  PLATFORM_PURPOSE_SYSTEM_JOBS,
  PlatformDatabaseService,
  mintOperatorContext,
  mintSystemContext,
  type PlatformAuditDescriptor,
  type PlatformClosureKey,
  type PlatformPurpose,
  type PlatformRole,
} from '../database';
import { PlatformPrismaService } from '../prisma/prisma.service';
import {
  AUTH_READS,
  AUTH_READ_PURPOSE,
  backupCodesPresentedRow,
  mfaStatusRow,
  type AuthActor,
} from './auth.reads.drizzle';
import {
  AUTH_WRITES,
  AUTH_WRITE_PURPOSE,
  BackupCodesAlreadyPresentedError,
  markBackupCodesPresentedRow,
} from './auth.writes.drizzle';
import {
  AUTH_MFA_SECRETS,
  AUTH_MFA_SECRET_WRITE_PURPOSE,
  activateMfaSecret,
  clearMfaSecretState,
  consumeMfaRecoveryCode,
  mfaChallengeUserRow,
  readMfaSecretState,
  regenerateMfaRecoveryCodes,
  setupMfaPendingSecret,
} from './mfa.secrets.drizzle';
import {
  generateTotpSecret,
  totpAuthUrl,
  verifyTotpCode,
} from './totp';

/** Recovery codes per enrollment; each is single-use. */
export const MFA_RECOVERY_CODE_COUNT = 10;
/**
 * Audit action marking that fresh BA backup codes were presented to an
 * operator at first central-ba login (survey §7.4 / Q5). BA has no
 * "codes never displayed" flag and `generate-backup-codes` issues a
 * fresh set on every call (invalidating the previous set), so the
 * console must call it once per operator and record the presentation.
 * The marker lives in the platform DB as an AuditLog row — no schema
 * change — and the check happens before the generate call, not after.
 */
export const BACKUP_CODES_PRESENTED_ACTION =
  'auth.mfa.backup-codes.presented';
/** Per-user cap on MFA verification attempts (TOTP guessing backstop). */
const VERIFY_LIMIT = 10;
const VERIFY_WINDOW_MS = 10 * 60_000;
/** Unambiguous characters: no 0/O, 1/I/L. */
const RECOVERY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

/**
 * Sentinel: recovery code already consumed concurrently. Thrown
 * inside the withPlatform tx so it rolls back with NO audit row
 * (gated-audit pattern); verifyLoginCode maps it to false.
 */
class RecoveryCodeAlreadyConsumedError extends Error {}

function hashRecoveryCode(code: string): string {
  return createHash('sha256').update(code).digest('hex');
}

/** Recovery codes are compared dash- and case-insensitively. */
function normalizeRecoveryCode(code: string): string {
  return String(code).replace(/[\s-]/g, '').toUpperCase();
}

export function generateRecoveryCode(): string {
  const bytes = randomBytes(10);
  let out = '';
  for (let i = 0; i < 10; i += 1) {
    out += RECOVERY_ALPHABET[bytes[i] % RECOVERY_ALPHABET.length];
    if (i === 4) out += '-';
  }
  return out;
}

export interface MfaStatus {
  enabled: boolean;
  /** SUPERADMIN accounts must enroll; enforced at login. */
  required: boolean;
  recoveryCodesRemaining: number;
}

@Injectable()
export class MfaService {
  private readonly logger = new Logger(MfaService.name);

  constructor(
    private readonly prisma: PlatformPrismaService,
    private readonly encryption: EncryptionService,
    private readonly audit: AuditService,
    private readonly limiter: RedisRateLimitService,
    // Platform P10-C dual-path (flag OFF = Prisma byte-identical).
    // Optional for direct-construction specs; Nest injects via
    // AuthModule's PlatformDatabaseModule + ClosureFlagsModule.
    // Non-secret legs convert under auth.reads/auth.writes
    // (P10-C); secret legs convert under auth.mfa.secrets
    // (P12-B, strict purpose auth.mfa.secret.write).
    @Optional()
    @InjectPlatformDatabase()
    private readonly platformDb?: PlatformDatabaseService,
    @Optional()
    @InjectClosureFlags()
    private readonly closureFlags?: ClosureFlagsService,
  ) {}

  private readsEnabled(): boolean {
    return !!(
      this.platformDb && this.closureFlags?.isEnabled(AUTH_READS)
    );
  }

  private writesEnabled(): boolean {
    return !!(
      this.platformDb && this.closureFlags?.isEnabled(AUTH_WRITES)
    );
  }

  private ctx(actor: AuthActor, purpose: 'read' | 'write') {
    return mintOperatorContext({
      operatorId: actor.id,
      role: actor.role as PlatformRole,
      purpose: purpose === 'read' ? AUTH_READ_PURPOSE : AUTH_WRITE_PURPOSE,
      operationClass: purpose,
    });
  }

  private secretsEnabled(): boolean {
    return !!(
      this.platformDb && this.closureFlags?.isEnabled(AUTH_MFA_SECRETS)
    );
  }

  private secretCtx(
    actor: AuthActor,
    purpose: PlatformPurpose,
    operationClass: 'read' | 'write',
  ) {
    return mintOperatorContext({
      operatorId: actor.id,
      role: actor.role as PlatformRole,
      purpose,
      operationClass,
    });
  }

  /** SQL secret path needs the flag AND a guard-authenticated actor. */
  private secretActor(actor?: AuthActor): AuthActor | undefined {
    return this.secretsEnabled() && actor?.id && actor?.role
      ? actor
      : undefined;
  }

  /**
   * Packet27-B challenge user read: SQL under auth.mfa.secrets
   * when the coordinator-registered purpose/job exist (guard
   * below — fail-to-Prisma until then, never a mint throw);
   * Prisma full-row byte-identical otherwise. Caller
   * (MfaController.challenge) has already verified the
   * mfaToken, so the SYSTEM identity is minted after proof of
   * subject, never from request data.
   */
  async challengeUser(userId: string) {
    const purpose = 'auth.mfa.challenge.read' as PlatformPurpose;
    if (
      this.secretsEnabled() &&
      (PLATFORM_PURPOSES as readonly string[]).includes(purpose) &&
      (
        PLATFORM_PURPOSE_SYSTEM_JOBS[purpose] as
          | readonly string[]
          | undefined
      )?.includes('auth-mfa-challenge')
    ) {
      return this.platformDb!.withPlatform(
        mintSystemContext({
          job: 'auth-mfa-challenge',
          purpose,
          operationClass: 'read',
        }),
        (tx) => mfaChallengeUserRow(tx, userId),
      );
    }
    return this.prisma.platformUser.findUnique({
      where: { id: userId },
    });
  }

  private async loadUser(userId: string) {
    // Packet36-C secret-strict: Prisma-fallback shared leg selects
    // only the fields its callers use — passwordHash and every
    // other column never leave the DB on this leg. (SQL whole-ops
    // re-read secret state in-tx under auth.mfa.secrets; this leg
    // is reached only flag-OFF / no-actor, byte-identical wire.)
    const user = await this.prisma.platformUser.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        role: true,
        status: true,
        mfaEnabledAt: true,
        mfaSecret: true,
        mfaPendingSecret: true,
        mfaRecoveryCodes: true,
      },
    });
    if (!user || user.status !== 'ACTIVE') {
      throw new UnauthorizedException('Platform account is not active');
    }
    return user;
  }

  async status(userId: string, actor?: AuthActor): Promise<MfaStatus> {
    // auth.reads dual-path (P10-C): presence + recovery-code count
    // only — secret columns are never selected on the SQL path.
    if (this.readsEnabled() && actor?.id && actor?.role) {
      return this.platformDb!.withPlatform(this.ctx(actor, 'read'), (tx) =>
        mfaStatusRow(tx, userId),
      );
    }
    const user = await this.loadUser(userId);
    return {
      enabled: !!user.mfaEnabledAt,
      required: user.role === 'SUPERADMIN',
      recoveryCodesRemaining: user.mfaRecoveryCodes?.length ?? 0,
    };
  }

  /**
   * Start enrollment (or rotation): stores a NEW encrypted pending secret.
   * The existing secret stays active until the pending one is verified, so
   * re-enrolling never locks the user out mid-setup. Returns the plaintext
   * secret once — the console shows it for the authenticator app.
   */
  async setup(
    userId: string,
    actor?: AuthActor,
  ): Promise<{ secret: string; otpauthUrl: string }> {
    // auth.mfa.secrets dual-path (P12-B): encrypted pending
    // secret is a write-only bind; plaintext generated app-side
    // and returned once, as Prisma. D1 audit is new here —
    // Prisma setup audited nothing; presence only, no secret.
    const secretActor = this.secretActor(actor);
    if (secretActor) {
      const secret = generateTotpSecret();
      const { email } = await this.platformDb!.withPlatform(
        this.secretCtx(secretActor, AUTH_MFA_SECRET_WRITE_PURPOSE, 'write'),
        (tx) =>
          setupMfaPendingSecret(tx, {
            userId,
            encryptedPendingSecret: this.encryption.encrypt(secret),
          }),
        {
          audit: {
            action: 'auth.mfa.setup.started',
            entity: 'PlatformUser',
            entityId: userId,
            after: { pendingSecretSet: true },
          },
        },
      );
      return { secret, otpauthUrl: totpAuthUrl('EcoMate', email, secret) };
    }
    const user = await this.loadUser(userId);
    const secret = generateTotpSecret();
    await this.prisma.platformUser.update({
      where: { id: userId },
      data: { mfaPendingSecret: this.encryption.encrypt(secret) },
    });
    return {
      secret,
      otpauthUrl: totpAuthUrl('EcoMate', user.email, secret),
    };
  }

  /**
   * Complete enrollment: proves the pending secret with a valid code, then
   * activates it and issues recovery codes (plaintext, shown once).
   * Revokes all refresh tokens — a session minted before MFA existed must
   * not keep working past enrollment.
   */
  async verifySetup(
    userId: string,
    code: string,
    actor?: AuthActor,
  ): Promise<{ recoveryCodes: string[] }> {
    await this.limiter.assert(
      `mfa:verify:${userId}`,
      VERIFY_LIMIT,
      VERIFY_WINDOW_MS,
      'Too many verification attempts. Try again later.',
    );
    // auth.mfa.secrets dual-path (P12-B): secret-state decision
    // read under the strict purpose, decrypt/verify app-side,
    // then conditional activation (proved pending secret as
    // WHERE-bind only) + session revoke + D1 audit, one tx.
    const secretActor = this.secretActor(actor);
    if (secretActor) {
      const state = await this.platformDb!.withPlatform(
        this.secretCtx(secretActor, AUTH_MFA_SECRET_WRITE_PURPOSE, 'read'),
        (tx) => readMfaSecretState(tx, userId),
      );
      if (!state || state.status !== 'ACTIVE') {
        throw new UnauthorizedException('Platform account is not active');
      }
      if (!state.mfaPendingSecret) {
        throw new BadRequestException(
          'No MFA setup in progress. Start setup first.',
        );
      }
      let pending: string;
      try {
        pending = this.encryption.decrypt(state.mfaPendingSecret);
      } catch {
        throw new BadRequestException(
          'The pending MFA secret cannot be read. Start setup again.',
        );
      }
      if (!verifyTotpCode(pending, code)) {
        throw new UnauthorizedException('Invalid verification code');
      }
      const recoveryCodes = Array.from(
        { length: MFA_RECOVERY_CODE_COUNT },
        generateRecoveryCode,
      );
      await this.platformDb!.withPlatform(
        this.secretCtx(secretActor, AUTH_MFA_SECRET_WRITE_PURPOSE, 'write'),
        (tx) =>
          activateMfaSecret(tx, {
            userId,
            provedPendingSecret: state.mfaPendingSecret!,
            recoveryCodeHashes: recoveryCodes.map((c) =>
              hashRecoveryCode(normalizeRecoveryCode(c)),
            ),
          }),
        {
          audit: {
            action: 'auth.mfa.enabled',
            entity: 'PlatformUser',
            entityId: userId,
            after: { sessionsRevoked: true },
          },
        },
      );
      return { recoveryCodes };
    }
    const user = await this.loadUser(userId);
    if (!user.mfaPendingSecret) {
      throw new BadRequestException(
        'No MFA setup in progress. Start setup first.',
      );
    }
    let pending: string;
    try {
      pending = this.encryption.decrypt(user.mfaPendingSecret);
    } catch {
      throw new BadRequestException(
        'The pending MFA secret cannot be read. Start setup again.',
      );
    }
    if (!verifyTotpCode(pending, code)) {
      throw new UnauthorizedException('Invalid verification code');
    }

    const recoveryCodes = Array.from(
      { length: MFA_RECOVERY_CODE_COUNT },
      generateRecoveryCode,
    );
    await this.prisma.$transaction([
      this.prisma.platformUser.update({
        where: { id: userId },
        data: {
          mfaSecret: user.mfaPendingSecret,
          mfaPendingSecret: null,
          mfaEnabledAt: new Date(),
          mfaRecoveryCodes: recoveryCodes.map((c) =>
            hashRecoveryCode(normalizeRecoveryCode(c)),
          ),
        },
      }),
      this.prisma.platformRefreshToken.updateMany({
        where: { userId, revokedAt: null },
        data: { revokedAt: new Date() },
      }),
    ]);
    await this.audit.record({
      actorId: userId,
      action: 'auth.mfa.enabled',
      entity: 'PlatformUser',
      entityId: userId,
      after: { sessionsRevoked: true },
    });
    return { recoveryCodes };
  }

  /**
   * Verify a login second-step code: a TOTP code, or a single-use recovery
   * code (consumed on success). Returns false on any failure — including
   * when the secret cannot be decrypted (fail closed).
   */
  async verifyLoginCode(
    user: { id: string; mfaSecret: string | null; mfaRecoveryCodes: string[] },
    code: string,
    actor?: AuthActor,
  ): Promise<boolean> {
    if (user.mfaSecret) {
      try {
        const secret = this.encryption.decrypt(user.mfaSecret);
        if (verifyTotpCode(secret, code)) return true;
      } catch (err) {
        this.logger.error(
          `MFA secret undecryptable for user ${user.id}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        return false;
      }
    }
    // Recovery codes: compare hashes timing-safely, consume on match.
    const presented = hashRecoveryCode(normalizeRecoveryCode(code));
    const stored = user.mfaRecoveryCodes ?? [];
    const matchIndex = stored.findIndex((hash) => {
      if (hash.length !== presented.length) return false;
      return timingSafeEqual(Buffer.from(hash), Buffer.from(presented));
    });
    if (matchIndex === -1) return false;
    // auth.mfa.secrets dual-path (P12-B): exactly-once
    // conditional consume — concurrent presentation of the
    // same code succeeds for one caller only; the loser gets
    // the same false as a wrong code. Actor is the account
    // itself (disable session, or challenge after mfaToken
    // verification), so the D1 audit actor matches Prisma's.
    const secretActor = this.secretActor(actor);
    if (secretActor) {
      try {
        await this.platformDb!.withPlatform(
          this.secretCtx(secretActor, AUTH_MFA_SECRET_WRITE_PURPOSE, 'write'),
          async (tx) => {
            const consumed = await consumeMfaRecoveryCode(tx, {
              userId: user.id,
              recoveryCodeHash: presented,
            });
            if (!consumed) throw new RecoveryCodeAlreadyConsumedError();
            return consumed;
          },
          {
            audit: (r) => ({
              action: 'auth.mfa.recovery.used',
              entity: 'PlatformUser',
              entityId: user.id,
              after: { remaining: r.remaining },
            }),
          },
        );
        return true;
      } catch (err) {
        if (err instanceof RecoveryCodeAlreadyConsumedError) return false;
        throw err;
      }
    }
    const remaining = stored.filter((_, i) => i !== matchIndex);
    await this.prisma.platformUser.update({
      where: { id: user.id },
      data: { mfaRecoveryCodes: remaining },
    });
    await this.audit.record({
      actorId: user.id,
      action: 'auth.mfa.recovery.used',
      entity: 'PlatformUser',
      entityId: user.id,
      after: { remaining: remaining.length },
    });
    return true;
  }

  /** Disable MFA (non-SUPERADMIN only) after proving possession. */
  async disable(
    userId: string,
    code: string,
    actor?: AuthActor,
  ): Promise<{ success: true }> {
    // auth.mfa.secrets dual-path (P12-B): same guard order as
    // Prisma (401 inactive -> 403 SUPERADMIN -> 400 not
    // enabled -> limiter -> prove -> clear); the disabled
    // audit rides the clear tx (D1). Recovery-code proof
    // consumes via verifyLoginCode's exactly-once leg first,
    // exactly as Prisma.
    const secretActor = this.secretActor(actor);
    if (secretActor) {
      const state = await this.platformDb!.withPlatform(
        this.secretCtx(secretActor, AUTH_MFA_SECRET_WRITE_PURPOSE, 'read'),
        (tx) => readMfaSecretState(tx, userId),
      );
      if (!state || state.status !== 'ACTIVE') {
        throw new UnauthorizedException('Platform account is not active');
      }
      if (state.role === 'SUPERADMIN') {
        throw new ForbiddenException(
          'SUPERADMIN accounts must keep MFA enabled. A different superadmin can reset it from the users list.',
        );
      }
      if (!state.mfaEnabled) {
        throw new BadRequestException('MFA is not enabled for this account');
      }
      await this.limiter.assert(
        `mfa:verify:${userId}`,
        VERIFY_LIMIT,
        VERIFY_WINDOW_MS,
        'Too many verification attempts. Try again later.',
      );
      const ok = await this.verifyLoginCode(
        {
          id: userId,
          mfaSecret: state.mfaSecret,
          mfaRecoveryCodes: state.mfaRecoveryCodes,
        },
        code,
        secretActor,
      );
      if (!ok) throw new UnauthorizedException('Invalid verification code');
      await this.clearMfa(userId, {
        actor: secretActor,
        purpose: AUTH_MFA_SECRET_WRITE_PURPOSE,
        closure: AUTH_MFA_SECRETS,
        audit: {
          action: 'auth.mfa.disabled',
          entity: 'PlatformUser',
          entityId: userId,
          after: { sessionsRevoked: true },
        },
      });
      return { success: true };
    }
    const user = await this.loadUser(userId);
    if (user.role === 'SUPERADMIN') {
      throw new ForbiddenException(
        'SUPERADMIN accounts must keep MFA enabled. A different superadmin can reset it from the users list.',
      );
    }
    if (!user.mfaEnabledAt) {
      throw new BadRequestException('MFA is not enabled for this account');
    }
    await this.limiter.assert(
      `mfa:verify:${userId}`,
      VERIFY_LIMIT,
      VERIFY_WINDOW_MS,
      'Too many verification attempts. Try again later.',
    );
    const ok = await this.verifyLoginCode(user, code);
    if (!ok) throw new UnauthorizedException('Invalid verification code');
    await this.clearMfa(userId);
    await this.audit.record({
      actorId: userId,
      action: 'auth.mfa.disabled',
      entity: 'PlatformUser',
      entityId: userId,
      after: { sessionsRevoked: true },
    });
    return { success: true };
  }

  /** Replace all recovery codes after proving possession with a TOTP code. */
  async regenerateRecoveryCodes(
    userId: string,
    code: string,
    actor?: AuthActor,
  ): Promise<{ recoveryCodes: string[] }> {
    // auth.mfa.secrets dual-path (P12-B): decision read,
    // decrypt/verify app-side, conditional replace gated on
    // the proved secret (WHERE-bind only) + D1 audit, one tx.
    const secretActor = this.secretActor(actor);
    if (secretActor) {
      const state = await this.platformDb!.withPlatform(
        this.secretCtx(secretActor, AUTH_MFA_SECRET_WRITE_PURPOSE, 'read'),
        (tx) => readMfaSecretState(tx, userId),
      );
      if (!state || state.status !== 'ACTIVE') {
        throw new UnauthorizedException('Platform account is not active');
      }
      if (!state.mfaEnabled || !state.mfaSecret) {
        throw new BadRequestException('MFA is not enabled for this account');
      }
      await this.limiter.assert(
        `mfa:verify:${userId}`,
        VERIFY_LIMIT,
        VERIFY_WINDOW_MS,
        'Too many verification attempts. Try again later.',
      );
      let secret: string;
      try {
        secret = this.encryption.decrypt(state.mfaSecret);
      } catch {
        throw new BadRequestException(
          'The MFA secret cannot be read. Ask a superadmin to reset MFA.',
        );
      }
      if (!verifyTotpCode(secret, code)) {
        throw new UnauthorizedException('Invalid verification code');
      }
      const recoveryCodes = Array.from(
        { length: MFA_RECOVERY_CODE_COUNT },
        generateRecoveryCode,
      );
      await this.platformDb!.withPlatform(
        this.secretCtx(secretActor, AUTH_MFA_SECRET_WRITE_PURPOSE, 'write'),
        (tx) =>
          regenerateMfaRecoveryCodes(tx, {
            userId,
            provedSecret: state.mfaSecret!,
            recoveryCodeHashes: recoveryCodes.map((c) =>
              hashRecoveryCode(normalizeRecoveryCode(c)),
            ),
          }),
        {
          audit: {
            action: 'auth.mfa.recovery.regenerated',
            entity: 'PlatformUser',
            entityId: userId,
          },
        },
      );
      return { recoveryCodes };
    }
    const user = await this.loadUser(userId);
    if (!user.mfaEnabledAt || !user.mfaSecret) {
      throw new BadRequestException('MFA is not enabled for this account');
    }
    await this.limiter.assert(
      `mfa:verify:${userId}`,
      VERIFY_LIMIT,
      VERIFY_WINDOW_MS,
      'Too many verification attempts. Try again later.',
    );
    let secret: string;
    try {
      secret = this.encryption.decrypt(user.mfaSecret);
    } catch {
      throw new BadRequestException(
        'The MFA secret cannot be read. Ask a superadmin to reset MFA.',
      );
    }
    if (!verifyTotpCode(secret, code)) {
      throw new UnauthorizedException('Invalid verification code');
    }
    const recoveryCodes = Array.from(
      { length: MFA_RECOVERY_CODE_COUNT },
      generateRecoveryCode,
    );
    await this.prisma.platformUser.update({
      where: { id: userId },
      data: {
        mfaRecoveryCodes: recoveryCodes.map((c) =>
          hashRecoveryCode(normalizeRecoveryCode(c)),
        ),
      },
    });
    await this.audit.record({
      actorId: userId,
      action: 'auth.mfa.recovery.regenerated',
      entity: 'PlatformUser',
      entityId: userId,
    });
    return { recoveryCodes };
  }

  /**
   * Clear all MFA state and revoke sessions. Used by self-disable and by
   * the SUPERADMIN-only reset (UsersService) for lost-device recovery.
   */
  async clearMfa(
    userId: string,
    sql?: {
      actor: AuthActor;
      purpose: PlatformPurpose;
      closure: PlatformClosureKey;
      audit: PlatformAuditDescriptor;
    },
  ): Promise<void> {
    // Secret dual-path (P12-B): self-disable passes
    // auth.mfa.secret.write / auth.mfa.secrets, the SUPERADMIN
    // reset passes users.mfa.write / users.secrets — the clear
    // + session revoke + caller's audit commit in one tx (D1).
    // Without `sql` (flag off / direct call) Prisma is unchanged
    // and the caller keeps its post-commit audit.record().
    if (
      sql &&
      this.platformDb &&
      this.closureFlags?.isEnabled(sql.closure) &&
      sql.actor?.id &&
      sql.actor?.role
    ) {
      await this.platformDb.withPlatform(
        this.secretCtx(sql.actor, sql.purpose, 'write'),
        (tx) => clearMfaSecretState(tx, userId),
        { audit: sql.audit },
      );
      return;
    }
    await this.prisma.$transaction([
      this.prisma.platformUser.update({
        where: { id: userId },
        data: {
          mfaSecret: null,
          mfaPendingSecret: null,
          mfaEnabledAt: null,
          mfaRecoveryCodes: [],
        },
      }),
      this.prisma.platformRefreshToken.updateMany({
        where: { userId, revokedAt: null },
        data: { revokedAt: new Date() },
      }),
    ]);
  }

  /**
   * Fresh-BA-backup-codes marker (Phase 4, survey §7.4): has this
   * operator already been shown fresh backup codes at a central-ba
   * login? Reads the `auth.mfa.backup-codes.presented` AuditLog row.
   * Migrated MFA users arrive with an encrypted EMPTY backup-code set,
   * so the console shows the fresh-codes screen when this is false.
   */
  async backupCodesPresentedStatus(
    userId: string,
    actor?: AuthActor,
  ): Promise<{ presented: boolean; presentedAt: string | null }> {
    if (this.readsEnabled() && actor?.id && actor?.role) {
      return this.platformDb!.withPlatform(this.ctx(actor, 'read'), (tx) =>
        backupCodesPresentedRow(tx, userId, BACKUP_CODES_PRESENTED_ACTION),
      );
    }
    const row = await this.prisma.auditLog.findFirst({
      where: { actorId: userId, action: BACKUP_CODES_PRESENTED_ACTION },
      select: { createdAt: true, after: true },
      orderBy: { createdAt: 'asc' },
    });
    if (!row) return { presented: false, presentedAt: null };
    // Stored after.presentedAt is the timestamp the marking call
    // returned; the audit row's DB-default createdAt is a few ms
    // later, so prefer the payload (fallback: legacy markers
    // without a parseable one) — keeps mark/status/re-fire equal.
    const stored = (row.after as { presentedAt?: unknown } | null)
      ?.presentedAt;
    const storedAt =
      typeof stored === 'string' ? new Date(stored) : null;
    return {
      presented: true,
      presentedAt:
        storedAt && !Number.isNaN(storedAt.getTime())
          ? storedAt.toISOString()
          : row.createdAt.toISOString(),
    };
  }

  /**
   * Record the presentation (idempotent — a second call is a no-op and
   * returns the original timestamp). Called by the console AFTER it
   * has shown the fresh codes once; the next login then skips the
   * screen instead of churning a new set.
   */
  async markBackupCodesPresented(
    userId: string,
    actor?: AuthActor,
  ): Promise<{ presented: boolean; presentedAt: string | null }> {
    // auth.writes dual-path (P10-C): advisory-locked absence proof
    // + the marker as the D1 in-tx audit row, exactly-once under
    // concurrency (Prisma check-then-insert could duplicate). An
    // existing marker rolls the tx back via sentinel — no second
    // audit row — and returns the original timestamp.
    if (this.writesEnabled() && actor?.id && actor?.role) {
      const presentedAt = new Date().toISOString();
      try {
        return await this.platformDb!.withPlatform(
          this.ctx(actor, 'write'),
          (tx) =>
            markBackupCodesPresentedRow(tx, {
              userId,
              action: BACKUP_CODES_PRESENTED_ACTION,
              presentedAt,
            }),
          {
            audit: {
              action: BACKUP_CODES_PRESENTED_ACTION,
              entity: 'PlatformUser',
              entityId: userId,
              after: { presentedAt },
            },
          },
        );
      } catch (err) {
        if (err instanceof BackupCodesAlreadyPresentedError) {
          return { presented: true, presentedAt: err.presentedAt };
        }
        throw err;
      }
    }
    const existing = await this.backupCodesPresentedStatus(userId);
    if (existing.presented) return existing;
    const presentedAt = new Date().toISOString();
    await this.audit.record({
      actorId: userId,
      action: BACKUP_CODES_PRESENTED_ACTION,
      entity: 'PlatformUser',
      entityId: userId,
      after: { presentedAt },
    });
    return { presented: true, presentedAt };
  }
}
