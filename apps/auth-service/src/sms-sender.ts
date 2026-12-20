// Phone-OTP SMS sender — the phone-number plugin's `sendOTP` callback.
// Mirror of src/mailer.ts, with one deliberate difference: the email
// plugin checks the user exists before calling its send callback, but
// the phone-number plugin (BA 1.7.28, dist/plugins/phone-number/
// routes.mjs `sendPhoneNumberOTP`) issues a code for ANY number with no
// user check — it would happily burn SMS credit on arbitrary numbers.
// So this sender gates BEFORE spending an SMS:
//
//   1. Resolve the tenant from the request Origin (registry reverse
//      lookup: host -> organization id). Unknown host -> send nothing.
//   2. The phone number must belong to a user (exact match on the
//      stored +880 E.164 number). Unknown number -> send nothing.
//   3. That user must be a MEMBER of the resolved tenant's org.
//      Non-member -> send nothing.
//
// Every gate failure logs `auth.sms.not_sent` with a reason and returns
// silently — the /phone-number/send-otp endpoint still answers success
// (anti-enumeration, same posture as the mailer: an attacker probing
// numbers learns nothing, and no SMS credit is spent).
//
// Metering: the live POST carries tenantId + a randomUUID reference, so
// platform-api's relay consumes the tenant's SMS balance (1 segment for
// the short ASCII OTP template) and the send is idempotent per
// reference. The OTP template is MACHINE-GENERATED (BTRC: OTP may be
// English or Bangla) — English, short ASCII, always 1 segment. The
// sender takes the message as a plain string so future
// (non-promotional, transactional) templates can be Bengali Unicode;
// NO promotional text is hardcoded anywhere in this service —
// promotional SMS must be Bengali Unicode per BTRC, and that template
// surface does not exist here.
//
// Security: never throws (a send failure must not break the OTP
// endpoint — the plugin answers "code sent" either way and the code
// simply never arrives); NEVER logs the code or the full phone number
// (masked phone only: +88017****678); the masked phone is what the
// audit/server logs carry too.
import { randomUUID } from 'node:crypto';
import type { AuthServiceConfig } from './config.js';
import type { PrismaClient } from './generated/prisma/index.js';
import { logger } from './logger.js';
import type { TenantRegistry } from './tenant-registry.js';
import type { ServiceTableDeps } from './database/service-tables.js';
import {
  directReadDeps,
  findMemberId,
  findUserIdByPhone,
} from './database/direct-reads.js';

// EcoMate OTP SMS — machine-generated, English, short ASCII (1 segment).
// The placeholder order is fixed: code first, then the product name.
export const SMS_OTP_MESSAGE = (code: string) =>
  `Your EcoMate login code is ${code}. It expires in 15 minutes. Never share it.`;

/** Mask a phone number for logs/audit: +8801712345678 -> +88017****678. */
export function maskPhone(phoneNumber: string): string {
  const digits = phoneNumber.replace(/\D/g, '');
  if (digits.length < 7) return '****';
  return `+${digits.slice(0, 5)}****${digits.slice(-3)}`;
}

export interface CapturedSms {
  phoneNumber: string;
  code: string;
  /** Tenant resolved from the request Origin, or null when the origin
   * could not be resolved (test mode has no registry — null there). */
  tenantId: string | null;
  message: string;
}

// Test-mode capture (AUTH_SMS_MODE=test): the OTP the plugin issued,
// retrievable by tests. The live path never stores the code.
let capturedSms: CapturedSms[] = [];

export function getCapturedSms(): CapturedSms[] {
  return [...capturedSms];
}

export function clearCapturedSms(): void {
  capturedSms = [];
}

export interface SmsSender {
  /**
   * Send a phone-OTP SMS, gated on tenant + user + membership (see
   * header). `origin` is the request Origin header value (may be
   * undefined when the plugin is invoked without an HTTP request —
   * then the tenant cannot be resolved and nothing is sent).
   * Never throws; never logs the code or the full phone number.
   */
  sendPhoneOtp(
    phoneNumber: string,
    code: string,
    origin?: string,
  ): Promise<void>;
}

export function createSmsSender(deps: {
  config: AuthServiceConfig;
  prisma: PrismaClient;
  registry: TenantRegistry | null;
  fetchFn?: typeof fetch;
  /** Boot-snapshot deps (packet 34 E direct-reads); absent = Prisma. */
  serviceTables?: ServiceTableDeps;
}): SmsSender {
  const { config, prisma, registry } = deps;
  const reads = directReadDeps(prisma, deps.serviceTables);
  const fetchFn = deps.fetchFn ?? fetch;

  return {
    async sendPhoneOtp(phoneNumber, code, origin) {
      const masked = maskPhone(phoneNumber);

      // --- Gate 1: resolve the tenant from the request Origin. ------
      let tenantId: string | null = null;
      if (origin) {
        try {
          const host = new URL(origin).host;
          tenantId = registry
            ? await registry.getTenantIdForHost(host)
            : null;
        } catch {
          tenantId = null;
        }
      }
      if (!tenantId) {
        logger.info('auth.sms.not_sent', {
          reason: 'tenant_unresolved',
          phoneNumber: masked,
        });
        return;
      }

      // --- Gate 2: the number must belong to a user. ----------------
      let user: { id: string } | null = null;
      try {
        user = await findUserIdByPhone(reads, phoneNumber);
      } catch (error) {
        logger.warn('auth.sms.not_sent', {
          reason: 'user_lookup_failed',
          phoneNumber: masked,
          error: error instanceof Error ? error.message : String(error),
        });
        return;
      }
      if (!user) {
        logger.info('auth.sms.not_sent', {
          reason: 'user_not_found',
          phoneNumber: masked,
          tenantId,
        });
        return;
      }

      // --- Gate 3: that user must be a member of the tenant. --------
      let member: { id: string } | null = null;
      try {
        member = await findMemberId(reads, {
          userId: user.id,
          organizationId: tenantId,
        });
      } catch (error) {
        logger.warn('auth.sms.not_sent', {
          reason: 'member_lookup_failed',
          phoneNumber: masked,
          tenantId,
          error: error instanceof Error ? error.message : String(error),
        });
        return;
      }
      if (!member) {
        logger.info('auth.sms.not_sent', {
          reason: 'not_member',
          phoneNumber: masked,
          tenantId,
        });
        return;
      }

      const message = SMS_OTP_MESSAGE(code);

      // --- Test mode: capture, do not send. -------------------------
      if (config.smsMode === 'test') {
        capturedSms.push({ phoneNumber, code, tenantId, message });
        logger.info('auth.sms.captured', { phoneNumber: masked, tenantId });
        return;
      }

      // --- Live mode: metered relay via platform-api. ---------------
      const url = `${config.platformApiUrl}/internal/saas-sms/send`;
      try {
        const res = await fetchFn(url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${config.internalServiceSecret}`,
          },
          body: JSON.stringify({
            tenantId,
            to: phoneNumber,
            message,
            reference: randomUUID(),
          }),
          signal: AbortSignal.timeout(5000),
        });
        if (!res.ok) {
          logger.warn('auth.sms.not_sent', {
            reason: 'relay_rejected',
            phoneNumber: masked,
            tenantId,
            status: res.status,
          });
          return;
        }
        logger.info('auth.sms.sent', { phoneNumber: masked, tenantId });
      } catch (error) {
        logger.warn('auth.sms.not_sent', {
          reason: 'relay_failed',
          phoneNumber: masked,
          tenantId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    },
  };
}
