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

export const MESSENGER_WEBHOOK_FIELDS =
  'messages,message_echoes,messaging_postbacks,message_deliveries,message_reads,messaging_reactions,messaging_referrals,messaging_optins';
export const INSTAGRAM_WEBHOOK_FIELDS =
  'messages,messaging_seen,messaging_postbacks,messaging_reactions,messaging_referrals,messaging_optins';

/** Send a text message via Messenger/Instagram Send API. Returns mid. */
export async function metaSendText(
  apps: InboxChannelApps,
  accountId: string,
  token: string,
  recipientId: string,
  text: string,
): Promise<string> {
  const body = await jsonFetch(graph(apps, `/${accountId}/messages`), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      recipient: { id: recipientId },
      messaging_type: 'RESPONSE',
      message: { text },
    }),
  });
  return String(body['message_id'] ?? '');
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
    const body = await jsonFetch(
      graph(apps, `/me/businesses?fields=id,name,owned_whatsapp_business_accounts{id,name}&access_token=${encodeURIComponent(token)}`),
      { method: 'GET' },
    );
    const data = Array.isArray(body['data']) ? body['data'] : [];
    for (const raw of data) {
      const biz = raw as Record<string, unknown>;
      const owned = (biz['owned_whatsapp_business_accounts'] ?? {}) as Record<string, unknown>;
      const rows = Array.isArray(owned['data']) ? owned['data'] : [];
      for (const row of rows) {
        const id = (row as Record<string, unknown>)['id'];
        if (id) wabas.push(String(id));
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

/** Send WhatsApp text (24h customer-service window). Returns wamid. */
export async function whatsappSendText(
  apps: InboxChannelApps,
  phoneNumberId: string,
  token: string,
  toE164: string,
  text: string,
): Promise<string> {
  const body = await jsonFetch(graph(apps, `/${phoneNumberId}/messages`), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      to: toE164.replace(/^\+/, ''),
      type: 'text',
      text: { body: text },
    }),
  });
  const messages = Array.isArray(body['messages']) ? body['messages'] : [];
  return String((messages[0] as Record<string, unknown> | undefined)?.['id'] ?? '');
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

/** Send TikTok DM text to an existing conversation. */
export async function tiktokSendText(
  businessId: string,
  token: string,
  conversationId: string,
  text: string,
): Promise<string> {
  const body = await jsonFetch(`${TIKTOK_BASE}/business/message/send/`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'Access-Token': token },
    body: JSON.stringify({
      business_id: businessId,
      recipient_type: 'CONVERSATION',
      conversation_id: conversationId,
      message_type: 'TEXT',
      text: { body: text },
    }),
  });
  const data = (body['data'] ?? {}) as Record<string, unknown>;
  return String(data['message_id'] ?? '');
}
