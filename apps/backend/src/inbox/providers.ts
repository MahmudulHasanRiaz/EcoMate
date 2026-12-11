/**
 * Provider API adapters for Unified Inbox channels. Endpoints/scopes
 * follow current official docs (checked 2026-12-06):
 * - Meta Messenger + Instagram (Unified Login): Facebook Login for
 *   Business dialog with config_id; code exchange at
 *   graph.facebook.com/{v}/oauth/access_token; Pages via /me/accounts
 *   (Page tokens); send POST /{page-or-ig-id}/messages; webhook
 *   subscribe POST /{id}/subscribed_apps.
 * - WhatsApp Cloud API: Embedded Signup config; code exchange ->
 *   BISU token; register POST /{phone-number-id}/register; subscribe
 *   POST /{waba-id}/subscribed_apps; send POST /{phone-number-id}/messages.
 * - TikTok Business Messaging API: account-holder auth URL from the
 *   app; token POST business-api.tiktok.com/open_api/v1.3/tt_user/oauth2/token/;
 *   send POST /business/message/send/ with Access-Token header.
 * All customer-facing use is review-gated by the providers; when the
 * platform app is unconfigured these functions are never called.
 */
import {
  graphVersion,
  InboxChannelApps,
} from './channel-apps.client';

export interface ProviderAccount {
  externalAccountId: string;
  displayName: string;
  accessToken: string;
  refreshToken?: string | null;
  tokenExpiresAt?: Date | null;
  scopes: string[];
  metadata?: Record<string, unknown>;
}

export class ProviderError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryable: boolean,
  ) {
    super(message);
  }
}

async function jsonFetch(
  url: string,
  init: RequestInit,
): Promise<Record<string, unknown>> {
  let res: Response;
  try {
    res = await fetch(url, { ...init, signal: AbortSignal.timeout(15000) });
  } catch (error) {
    throw new ProviderError(
      `Provider unreachable: ${error instanceof Error ? error.message : String(error)}`,
      0,
      true,
    );
  }
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  // TikTok answers HTTP 200 with a non-zero top-level `code` on
  // failure (Go sender parity) — reading that as success stored an
  // empty external id. Meta bodies carry no numeric top-level code.
  if (res.ok && typeof body['code'] === 'number' && body['code'] !== 0) {
    throw new ProviderError(
      String(body['message'] ?? `TikTok error ${body['code']}`),
      res.status,
      false,
    );
  }
  if (!res.ok) {
    const err = (body['error'] ?? {}) as Record<string, unknown>;
    const message = String(
      err['message'] ?? body['message'] ?? `Provider HTTP ${res.status}`,
    );
    throw new ProviderError(message, res.status, res.status >= 500 || res.status === 429);
  }
  return body;
}

function graph(apps: InboxChannelApps, path: string): string {
  return `https://graph.facebook.com/${graphVersion(apps)}${path}`;
}

/** Facebook Login for Business authorize URL (Messenger/Instagram/WhatsApp). */
export function metaAuthorizeUrl(
  apps: InboxChannelApps,
  configId: string,
  redirectUri: string,
  state: string,
): string {
  const qs = new URLSearchParams({
    client_id: apps.meta.appId ?? '',
    redirect_uri: redirectUri,
    config_id: configId,
    response_type: 'code',
    override_default_response_type: 'true',
    state,
  });
  return `https://www.facebook.com/${graphVersion(apps)}/dialog/oauth?${qs}`;
}

/**
 * TikTok Login Kit authorize URL. The console stores only the base
 * authorization URL (https://www.tiktok.com/v2/auth/authorize/);
 * TikTok requires client_key + scope + response_type=code on top of
 * redirect_uri/state — a bare base URL fails at TikTok with a
 * missing-parameter error, so always build the full query here.
 * Scope is the app's approved baseline (user.info.basic).
 */
export function tiktokAuthorizeUrl(
  apps: InboxChannelApps,
  redirectUri: string,
  state: string,
): string {
  const url = new URL(apps.tiktok.authUrl as string);
  url.searchParams.set('client_key', apps.tiktok.clientId ?? '');
  url.searchParams.set('scope', 'user.info.basic');
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('state', state);
  return url.toString();
}

export async function metaExchangeCode(
  apps: InboxChannelApps,
  code: string,
  redirectUri: string,
): Promise<{ accessToken: string; expiresAt: Date | null }> {
  const qs = new URLSearchParams({
    client_id: apps.meta.appId ?? '',
    client_secret: apps.meta.appSecret ?? '',
    redirect_uri: redirectUri,
    code,
  });
  const body = await jsonFetch(graph(apps, `/oauth/access_token?${qs}`), {
    method: 'GET',
  });
  const token = String(body['access_token'] ?? '');
  if (!token) throw new ProviderError('Meta code exchange returned no token', 502, false);
  const expiresIn = Number(body['expires_in'] ?? 0);
  return {
    accessToken: token,
    expiresAt: expiresIn > 0 ? new Date(Date.now() + expiresIn * 1000) : null,
  };
}

/** Pages granted to the authorizing person, with Page access tokens. */
export async function metaListPages(
  apps: InboxChannelApps,
  userToken: string,
): Promise<ProviderAccount[]> {
  const body = await jsonFetch(
    graph(apps, `/me/accounts?fields=id,name,access_token,instagram_business_account{id,username}&access_token=${encodeURIComponent(userToken)}`),
    { method: 'GET' },
  );
  const data = Array.isArray(body['data']) ? body['data'] : [];
  return data
    .map((raw) => raw as Record<string, unknown>)
    .filter((p) => p['id'] && p['access_token'])
    .map((p) => {
      const ig = (p['instagram_business_account'] ?? null) as
        | Record<string, unknown>
        | null;
      return {
        externalAccountId: String(p['id']),
        displayName: String(p['name'] ?? p['id']),
        accessToken: String(p['access_token']),
        scopes: ['pages_messaging', 'pages_manage_metadata'],
        metadata: ig?.['id']
          ? { instagramAccountId: String(ig['id']), instagramUsername: String(ig['username'] ?? '') }
          : {},
      };
    });
}

export async function metaSubscribe(
  apps: InboxChannelApps,
  accountId: string,
  token: string,
  fields: string,
): Promise<void> {
  await jsonFetch(
    graph(apps, `/${accountId}/subscribed_apps?subscribed_fields=${fields}&access_token=${encodeURIComponent(token)}`),
    { method: 'POST' },
  );
}

// message_reactions / message_edits / messaging_handovers are
// subscribed on both Meta surfaces so reaction, edit/delete and
// handover/standby events reach ingest (see inbox-webhooks.controller).
export const MESSENGER_WEBHOOK_FIELDS =
  'messages,message_echoes,messaging_postbacks,message_deliveries,message_reads,messaging_reactions,message_reactions,message_edits,messaging_handovers,messaging_referrals,messaging_optins';
export const INSTAGRAM_WEBHOOK_FIELDS =
  'messages,messaging_seen,messaging_postbacks,messaging_reactions,message_reactions,message_edits,messaging_handovers,messaging_referrals,messaging_optins';

async function metaPost(
  apps: InboxChannelApps,
  accountId: string,
  token: string,
  edge: string,
  payload: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  return jsonFetch(graph(apps, `/${accountId}/${edge}`), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(payload),
  });
}

/**
 * Send one Messenger/Instagram Send API payload (text, attachment,
 * generic-template catalog, quick_replies, IG reply_to quote — the
 * caller composes `message`). Returns mid.
 * NOTE: Messenger has no quote/reply_to send parameter (Instagram
 * does); Messenger quotes stay a local snapshot only — documented,
 * never silently faked as a provider quote.
 */
export async function metaSendMessage(
  apps: InboxChannelApps,
  accountId: string,
  token: string,
  recipientId: string,
  message: Record<string, unknown>,
): Promise<string> {
  const body = await metaPost(apps, accountId, token, 'messages', {
    recipient: { id: recipientId },
    messaging_type: 'RESPONSE',
    message,
  });
  return String(body['message_id'] ?? '');
}

/** Send a text message via Messenger/Instagram Send API. Returns mid. */
export async function metaSendText(
  apps: InboxChannelApps,
  accountId: string,
  token: string,
  recipientId: string,
  text: string,
): Promise<string> {
  return metaSendMessage(apps, accountId, token, recipientId, { text });
}

/** Meta sender_action: mark_seen / typing_on / typing_off. */
export async function metaSenderAction(
  apps: InboxChannelApps,
  accountId: string,
  token: string,
  recipientId: string,
  action: 'mark_seen' | 'typing_on' | 'typing_off',
): Promise<void> {
  await metaPost(apps, accountId, token, 'messages', {
    recipient: { id: recipientId },
    sender_action: action,
  });
}

/**
 * React / unreact on Messenger or Instagram. Instagram only supports
 * the "love" reaction, so a heart emoji maps to `love` and any other
 * emoji is an honest non-retryable error instead of a wrong reaction.
 * Empty emoji = unreact.
 */
export async function metaSendReaction(
  apps: InboxChannelApps,
  accountId: string,
  token: string,
  recipientId: string,
  targetMid: string,
  emoji: string,
  channel: 'MESSENGER' | 'INSTAGRAM',
): Promise<void> {
  if (!emoji) {
    await metaPost(apps, accountId, token, 'messages', {
      recipient: { id: recipientId },
      sender_action: 'unreact',
      payload: { message_id: targetMid },
    });
    return;
  }
  let reaction = emoji;
  if (channel === 'INSTAGRAM') {
    if (!['❤️', '❤', '♥️', '♥', 'love'].includes(emoji)) {
      throw new ProviderError(
        'Instagram only supports the love (❤️) reaction',
        400,
        false,
      );
    }
    reaction = 'love';
  }
  await metaPost(apps, accountId, token, 'messages', {
    recipient: { id: recipientId },
    sender_action: 'react',
    payload: { message_id: targetMid, reaction },
  });
}

/**
 * Messenger handover protocol. `pass` -> pass_thread_control to
 * targetAppId, `take` -> take_thread_control, `release` -> pass back
 * to the primary receiver (Meta has no release edge; targetAppId is
 * the app to release to and is required).
 */
export async function metaHandover(
  apps: InboxChannelApps,
  accountId: string,
  token: string,
  recipientId: string,
  action: 'pass' | 'take' | 'release',
  targetAppId?: string | null,
  metadata?: string,
): Promise<void> {
  if (action === 'take') {
    await metaPost(apps, accountId, token, 'take_thread_control', {
      recipient: { id: recipientId },
      ...(metadata ? { metadata } : {}),
    });
    return;
  }
  if (!targetAppId) {
    throw new ProviderError(
      `Handover ${action} requires targetAppId (the app receiving thread control)`,
      400,
      false,
    );
  }
  await metaPost(apps, accountId, token, 'pass_thread_control', {
    recipient: { id: recipientId },
    target_app_id: targetAppId,
    ...(metadata ? { metadata } : {}),
  });
}

/** WhatsApp: list WABAs + phone numbers for the BISU token. */
export async function whatsappListNumbers(
  apps: InboxChannelApps,
  token: string,
  wabaId?: string,
): Promise<ProviderAccount[]> {
  const wabas: string[] = [];
  if (wabaId) {
    wabas.push(wabaId);
  } else {
    // Embedded Signup grants only whatsapp_business_* scopes, so
    // /me/businesses fails with Missing Permission (it needs
    // business_management). The granted WABA ids are the
    // granular_scopes target_ids on the BISU token itself.
    const appToken = `${apps.meta.appId ?? ''}|${apps.meta.appSecret ?? ''}`;
    const body = await jsonFetch(
      graph(
        apps,
        `/debug_token?input_token=${encodeURIComponent(token)}&access_token=${encodeURIComponent(appToken)}`,
      ),
      { method: 'GET' },
    );
    const data = (body['data'] ?? {}) as Record<string, unknown>;
    const granular = Array.isArray(data['granular_scopes'])
      ? data['granular_scopes']
      : [];
    for (const raw of granular) {
      const scope = raw as Record<string, unknown>;
      if (
        scope['scope'] !== 'whatsapp_business_management' &&
        scope['scope'] !== 'whatsapp_business_messaging'
      ) {
        continue;
      }
      const targets = Array.isArray(scope['target_ids'])
        ? scope['target_ids']
        : [];
      for (const id of targets) {
        if (id && !wabas.includes(String(id))) wabas.push(String(id));
      }
    }
  }
  const accounts: ProviderAccount[] = [];
  for (const waba of wabas) {
    const body = await jsonFetch(
      graph(apps, `/${waba}/phone_numbers?fields=id,display_phone_number,verified_name&access_token=${encodeURIComponent(token)}`),
      { method: 'GET' },
    );
    const data = Array.isArray(body['data']) ? body['data'] : [];
    for (const raw of data) {
      const num = raw as Record<string, unknown>;
      if (!num['id']) continue;
      accounts.push({
        externalAccountId: String(num['id']),
        displayName: String(num['verified_name'] ?? num['display_phone_number'] ?? num['id']),
        accessToken: token,
        scopes: ['whatsapp_business_messaging', 'whatsapp_business_management'],
        metadata: { wabaId: waba, displayPhoneNumber: String(num['display_phone_number'] ?? '') },
      });
    }
  }
  return accounts;
}

export async function whatsappSubscribe(
  apps: InboxChannelApps,
  wabaId: string,
  token: string,
): Promise<void> {
  await jsonFetch(
    graph(apps, `/${wabaId}/subscribed_apps?access_token=${encodeURIComponent(token)}`),
    { method: 'POST' },
  );
}

/**
 * Send one WhatsApp Cloud API payload (text / media by link /
 * location / contacts / interactive buttons / template / reaction,
 * optionally quoting via `context: {message_id}`). Returns wamid.
 */
export async function whatsappSendMessage(
  apps: InboxChannelApps,
  phoneNumberId: string,
  token: string,
  toE164: string,
  payload: Record<string, unknown>,
): Promise<string> {
  const body = await jsonFetch(graph(apps, `/${phoneNumberId}/messages`), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: toE164.replace(/^\+/, ''),
      ...payload,
    }),
  });
  const messages = Array.isArray(body['messages']) ? body['messages'] : [];
  return String((messages[0] as Record<string, unknown> | undefined)?.['id'] ?? '');
}

/** Send WhatsApp text (24h customer-service window). Returns wamid. */
export async function whatsappSendText(
  apps: InboxChannelApps,
  phoneNumberId: string,
  token: string,
  toE164: string,
  text: string,
): Promise<string> {
  return whatsappSendMessage(apps, phoneNumberId, token, toE164, {
    type: 'text',
    text: { body: text },
  });
}

/**
 * Mark an inbound WhatsApp message read; the typing indicator rides
 * the same call (`typing_indicator`) and expires on its own — there
 * is no typing-off call. Caller passes the latest inbound wamid.
 */
export async function whatsappMarkRead(
  apps: InboxChannelApps,
  phoneNumberId: string,
  token: string,
  wamid: string,
  typing = false,
): Promise<void> {
  await jsonFetch(graph(apps, `/${phoneNumberId}/messages`), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      status: 'read',
      message_id: wamid,
      ...(typing ? { typing_indicator: { type: 'text' } } : {}),
    }),
  });
}

/**
 * WhatsApp thread control (coexistence handover) — best-effort and
 * config-gated by the caller (connection metadata flag); the edge is
 * only available to numbers onboarded for coexistence, so this is
 * never attempted on a plain Cloud API number.
 */
export async function whatsappThreadControl(
  apps: InboxChannelApps,
  phoneNumberId: string,
  token: string,
  toE164: string,
  action: 'pass' | 'take' | 'release',
  targetAppId?: string | null,
): Promise<void> {
  await jsonFetch(graph(apps, `/${phoneNumberId}/thread_control`), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      to: toE164.replace(/^\+/, ''),
      action,
      ...(targetAppId ? { target_app_id: targetAppId } : {}),
    }),
  });
}

const TIKTOK_BASE = 'https://business-api.tiktok.com/open_api/v1.3';

export async function tiktokExchangeCode(
  apps: InboxChannelApps,
  authCode: string,
  redirectUri: string,
): Promise<ProviderAccount> {
  const body = await jsonFetch(`${TIKTOK_BASE}/tt_user/oauth2/token/`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      client_id: apps.tiktok.clientId,
      client_secret: apps.tiktok.clientSecret,
      grant_type: 'authorization_code',
      auth_code: authCode,
      redirect_uri: redirectUri,
    }),
  });
  const data = (body['data'] ?? {}) as Record<string, unknown>;
  const token = String(data['access_token'] ?? '');
  const openId = String(data['open_id'] ?? '');
  if (!token || !openId) {
    throw new ProviderError('TikTok token exchange returned no token/open_id', 502, false);
  }
  const expiresIn = Number(data['expires_in'] ?? 0);
  return {
    externalAccountId: openId,
    displayName: 'TikTok Business',
    accessToken: token,
    refreshToken: data['refresh_token'] ? String(data['refresh_token']) : null,
    tokenExpiresAt: expiresIn > 0 ? new Date(Date.now() + expiresIn * 1000) : null,
    scopes: ['Business Messaging Read', 'Business Messaging Send'],
  };
}

export async function tiktokRefreshToken(
  apps: InboxChannelApps,
  refreshToken: string,
): Promise<{ accessToken: string; refreshToken: string | null; expiresAt: Date | null }> {
  const body = await jsonFetch(`${TIKTOK_BASE}/tt_user/oauth2/refresh_token/`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      client_id: apps.tiktok.clientId,
      client_secret: apps.tiktok.clientSecret,
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
    }),
  });
  const data = (body['data'] ?? {}) as Record<string, unknown>;
  const expiresIn = Number(data['expires_in'] ?? 0);
  return {
    accessToken: String(data['access_token'] ?? ''),
    refreshToken: data['refresh_token'] ? String(data['refresh_token']) : null,
    expiresAt: expiresIn > 0 ? new Date(Date.now() + expiresIn * 1000) : null,
  };
}

/**
 * Send one TikTok Business Messaging payload to an existing
 * conversation (TEXT, QA card, or a quote via
 * `referenced_message_info`). Returns message_id.
 */
export async function tiktokSendMessage(
  businessId: string,
  token: string,
  conversationId: string,
  payload: Record<string, unknown>,
): Promise<string> {
  const body = await jsonFetch(`${TIKTOK_BASE}/business/message/send/`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'Access-Token': token },
    body: JSON.stringify({
      business_id: businessId,
      recipient_type: 'CONVERSATION',
      conversation_id: conversationId,
      ...payload,
    }),
  });
  const data = (body['data'] ?? {}) as Record<string, unknown>;
  return String(data['message_id'] ?? '');
}

/** Send TikTok DM text to an existing conversation. */
export async function tiktokSendText(
  businessId: string,
  token: string,
  conversationId: string,
  text: string,
): Promise<string> {
  return tiktokSendMessage(businessId, token, conversationId, {
    message_type: 'TEXT',
    text: { body: text },
  });
}

/** TikTok SENDER_ACTION: MARK_READ / TYPING (no typing-off action). */
export async function tiktokSenderAction(
  businessId: string,
  token: string,
  conversationId: string,
  action: 'MARK_READ' | 'TYPING',
): Promise<void> {
  await tiktokSendMessage(businessId, token, conversationId, {
    message_type: 'SENDER_ACTION',
    sender_action: { action },
  });
}
