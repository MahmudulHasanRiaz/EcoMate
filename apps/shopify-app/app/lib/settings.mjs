// Per-shop app settings: the MAIN toggles only (Boss decision 2026-12-13 —
// embedded app home shows connection/sync + main toggles; detailed config
// lives in EcoMate tenant admin and arrives via the bridge /config pull).
//
// Tracking gate (same decision): enabling tracking REQUIRES the merchant to
// confirm Shopify built-in data sharing is OFF (Facebook/Google/TikTok
// channels + customer-events pixels), because leaving it on duplicates
// events and fires an instant Purchase outside EcoMate control. The
// confirmation gates TRACKING ONLY — install, COD, guards and order flow
// work without it. Revoking the confirmation disables tracking immediately.
import { normalizeThankYouConfig } from './thankyou.mjs';

export const COD_MODES = ['popup', 'native', 'both'];
export const FAIL_MODES = ['open', 'closed'];

export class SettingsError extends Error {
  constructor(message, code = 'invalid_settings', status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export function defaultSettings(env = {}) {
  return {
    // COD popup form and/or Shopify native checkout (merchant-selectable).
    codMode: COD_MODES.includes(env.COD_MODE) ? env.COD_MODE : 'both',
    // Guard outage posture: fail-open default (protect merchant revenue),
    // fail-closed is an explicit merchant choice.
    failMode: env.FAIL_CLOSED === 'true' ? 'closed' : 'open',
    guards: {
      phoneValidation: true,
      blocklist: true,        // phone/IP block verdict from EcoMate
      orderRestriction: true, // repeat-order restriction verdict
      codCeiling: true,       // hide COD above tenant ceiling (function)
      incompleteCapture: true,
    },
    tracking: {
      enabled: false,
      builtInDataSharingOffConfirmed: false,
      confirmedAt: null,
      confirmedBy: null,
    },
    // Fallback thank-you/order-status content when EcoMate bridge config
    // carries none yet (custom-app installs). Bridge config wins field-wise.
    thankYou: normalizeThankYouConfig({ enabled: true }),
  };
}

const bool = (v, fallback) => (typeof v === 'boolean' ? v : fallback);

/** Lenient normalisation of stored settings; enforces the tracking invariant. */
export function normalizeSettings(raw = {}, env = {}) {
  const d = defaultSettings(env);
  const s = raw && typeof raw === 'object' ? raw : {};
  const tracking = {
    enabled: bool(s.tracking?.enabled, d.tracking.enabled),
    builtInDataSharingOffConfirmed: bool(
      s.tracking?.builtInDataSharingOffConfirmed, d.tracking.builtInDataSharingOffConfirmed,
    ),
    confirmedAt: typeof s.tracking?.confirmedAt === 'string' ? s.tracking.confirmedAt : null,
    confirmedBy: typeof s.tracking?.confirmedBy === 'string' ? s.tracking.confirmedBy.slice(0, 128) : null,
  };
  // Invariant: tracking can never be on without the OFF confirmation,
  // even if stored data was hand-edited or written by an older build.
  if (!tracking.builtInDataSharingOffConfirmed) tracking.enabled = false;
  return {
    codMode: COD_MODES.includes(s.codMode) ? s.codMode : d.codMode,
    failMode: FAIL_MODES.includes(s.failMode) ? s.failMode : d.failMode,
    guards: Object.fromEntries(
      Object.entries(d.guards).map(([k, v]) => [k, bool(s.guards?.[k], v)]),
    ),
    tracking,
    thankYou: normalizeThankYouConfig(s.thankYou ?? d.thankYou),
  };
}

export function trackingEffective(settings) {
  const t = normalizeSettings(settings).tracking;
  return t.enabled && t.builtInDataSharingOffConfirmed;
}

/**
 * Apply a merchant patch (embedded home / admin API). Strict on enums and
 * on the tracking gate; unknown keys are ignored, never stored.
 * @returns normalised settings (persist this)
 */
export function applySettingsPatch(existing, patch = {}, { now = new Date(), actor = null, env = {} } = {}) {
  const current = normalizeSettings(existing, env);
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new SettingsError('settings patch must be an object');
  }
  const next = structuredClone(current);

  if (patch.codMode !== undefined) {
    if (!COD_MODES.includes(patch.codMode)) {
      throw new SettingsError(`codMode must be one of ${COD_MODES.join('|')}`);
    }
    next.codMode = patch.codMode;
  }
  if (patch.failMode !== undefined) {
    if (!FAIL_MODES.includes(patch.failMode)) {
      throw new SettingsError(`failMode must be one of ${FAIL_MODES.join('|')}`);
    }
    next.failMode = patch.failMode;
  }
  if (patch.guards !== undefined) {
    if (!patch.guards || typeof patch.guards !== 'object') throw new SettingsError('guards must be an object');
    for (const k of Object.keys(next.guards)) {
      if (patch.guards[k] !== undefined) {
        if (typeof patch.guards[k] !== 'boolean') throw new SettingsError(`guards.${k} must be boolean`);
        next.guards[k] = patch.guards[k];
      }
    }
  }
  if (patch.thankYou !== undefined) {
    next.thankYou = normalizeThankYouConfig({ ...current.thankYou, ...patch.thankYou });
  }
  if (patch.tracking !== undefined) {
    if (!patch.tracking || typeof patch.tracking !== 'object') throw new SettingsError('tracking must be an object');
    const confirm = patch.tracking.builtInDataSharingOffConfirmed;
    if (confirm !== undefined && typeof confirm !== 'boolean') {
      throw new SettingsError('tracking.builtInDataSharingOffConfirmed must be boolean');
    }
    if (patch.tracking.enabled !== undefined && typeof patch.tracking.enabled !== 'boolean') {
      throw new SettingsError('tracking.enabled must be boolean');
    }
    const confirmedAfter = confirm ?? current.tracking.builtInDataSharingOffConfirmed;
    if (patch.tracking.enabled === true && !confirmedAfter) {
      throw new SettingsError(
        'Tracking cannot be enabled until you confirm Shopify built-in data sharing is OFF '
        + '(Facebook & Instagram, Google & YouTube, TikTok channels and Settings → Customer events). '
        + 'This confirmation gates tracking only — COD, guards and orders keep working without it.',
        'tracking_gate_builtin_sharing_not_confirmed_off',
        422,
      );
    }
    if (confirm === true && !current.tracking.builtInDataSharingOffConfirmed) {
      next.tracking.confirmedAt = now.toISOString();
      next.tracking.confirmedBy = actor ? String(actor).slice(0, 128) : null;
    }
    if (confirm === false) {
      next.tracking.confirmedAt = null;
      next.tracking.confirmedBy = null;
      next.tracking.enabled = false; // revoking confirmation stops tracking now
    }
    if (confirm !== undefined) next.tracking.builtInDataSharingOffConfirmed = confirm;
    if (patch.tracking.enabled !== undefined) next.tracking.enabled = patch.tracking.enabled;
  }
  return normalizeSettings(next, env);
}

/** Public subset safe for checkout/theme extensions (no secrets, no actor). */
export function publicSettings(settings) {
  const s = normalizeSettings(settings);
  return {
    codMode: s.codMode,
    failMode: s.failMode,
    guards: s.guards,
    trackingEnabled: trackingEffective(s),
  };
}
