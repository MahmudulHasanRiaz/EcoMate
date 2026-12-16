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
  /** Provider profile picture (Page / IG / WhatsApp / TikTok avatar),
   *  shown as the account logo by default (Boss 2026-12-16). */
  profilePictureUrl?: string | null;
}

export class ProviderError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryable: boolean,
    /** Provider error code (Meta `error.code`), when present. */
    readonly code?: number | null,
    readonly subcode?: number | null,
  ) {
    super(message);
  }
}

/**
 * Retry classification by provider error code, not HTTP status alone
 * (Boss 2026-12-16): Meta answers transient failures with HTTP 400 +
 * code 2 ('Service temporarily unavailable' — the Instagram image
 * failure) and rate limits with codes 4/17/32/613; HTTP-status-only
 * logic marked those FAILED on the first attempt. Code 100 (invalid
 * parameter / robots.txt media refusal / upload attachment failure)
 * never succeeds on retry — fail clear immediately. BullMQ already
 * retries retryable throws 5x with exponential backoff (5s base).
 */
const RETRYABLE_PROVIDER_CODES = new Set([
  1, 2, // Meta transient / service temporarily unavailable
  4, 17, 32, 613, // Meta rate limits (app / user / page / calls)
  80004, // Meta messaging rate limit
  130429, 131056, 133016, // WhatsApp rate / pair-rate / throughput
]);
export function isRetryableProviderError(
  status: number,
  code?: number | null,
): boolean {
  if (code != null && code !== 0) return RETRYABLE_PROVIDER_CODES.has(code);
  return status >= 500 || status === 429 || status === 0;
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
    const code = typeof err['code'] === 'number' ? err['code'] : null;
    const subcode =
      typeof err['error_subcode'] === 'number' ? err['error_subcode'] : null;
    const raw = String(
      err['message'] ?? body['message'] ?? `Provider HTTP ${res.status}`,
    );
    // Keep the (#code) prefix staff saw live — it is the fastest
    // diagnosis handle in the Failed label.
    const message =
      code != null && !raw.startsWith('(#') ? `(#${code}) ${raw}` : raw;
    throw new ProviderError(
      message,
      res.status,
      isRetryableProviderError(res.status, code),
      code,
      subcode,
    );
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
  extras?: Record<string, unknown>,
): string {
  const qs = new URLSearchParams({
    client_id: apps.meta.appId ?? '',
    redirect_uri: redirectUri,
    config_id: configId,
    response_type: 'code',
    override_default_response_type: 'true',
    state,
    // Embedded Signup v4 launch marker, same shape FB.login sends.
    ...(extras ? { extras: JSON.stringify(extras) } : {}),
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
  redirectUri: string | null,
): Promise<{ accessToken: string; expiresAt: Date | null }> {
  const qs = new URLSearchParams({
    client_id: apps.meta.appId ?? '',
    client_secret: apps.meta.appSecret ?? '',
    // Embedded Signup (FB.login) codes exchange WITHOUT redirect_uri;
    // sending one makes Meta reject the exchange.
    ...(redirectUri ? { redirect_uri: redirectUri } : {}),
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

export interface MetaAssetDiagnostics {
  tokenType: string | null;
  scopes: string[];
  granularTargets: Record<string, string[]>;
  steps: string[];
}

export interface MetaChannelAccountsResult {
  accounts: ProviderAccount[];
  diagnostics: MetaAssetDiagnostics;
}

const PAGE_SCOPES = [
  'pages_show_list',
  'pages_messaging',
  'pages_manage_metadata',
  'pages_read_engagement',
  'pages_manage_engagement',
];
const IG_SCOPES = [
  'instagram_basic',
  'instagram_manage_messages',
  'instagram_business_basic',
  'instagram_business_manage_messages',
];
const PAGE_FIELDS =
  'id,name,access_token,picture{url},instagram_business_account{id,username,profile_picture_url}';

function pictureUrl(raw: Record<string, unknown>): string | null {
  const pic = raw['picture'] as Record<string, unknown> | undefined;
  const data = (pic?.['data'] ?? pic) as Record<string, unknown> | undefined;
  const url = data?.['url'];
  return typeof url === 'string' && url.startsWith('http') ? url : null;
}
function httpUrl(v: unknown): string | null {
  return typeof v === 'string' && v.startsWith('http') ? v : null;
}

async function graphGet(
  apps: InboxChannelApps,
  path: string,
  token: string,
): Promise<Record<string, unknown>> {
  return jsonFetch(graph(apps, path), {
    method: 'GET',
    headers: { authorization: `Bearer ${token}` },
  });
}

async function tryGraphGet(
  apps: InboxChannelApps,
  path: string,
  token: string,
): Promise<{ body: Record<string, unknown> | null; error: string | null }> {
  try {
    return { body: await graphGet(apps, path, token), error: null };
  } catch (error) {
    return {
      body: null,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/** Real customer name for a Messenger PSID / Instagram IGSID, so a
 * first-time sender is never shown as "Unknown customer". Best-effort:
 * any provider error returns null and ingestion continues unnamed
 * (retried on their next message). */
export async function metaFetchCustomerName(
  apps: InboxChannelApps,
  channel: 'MESSENGER' | 'INSTAGRAM',
  senderId: string,
  token: string,
): Promise<string | null> {
  const fields =
    channel === 'MESSENGER' ? 'first_name,last_name,name' : 'name,username';
  const { body } = await tryGraphGet(
    apps,
    `/${encodeURIComponent(senderId)}?fields=${fields}`,
    token,
  );
  if (!body) return null;
  const full = [body['first_name'], body['last_name']]
    .map((v) => (typeof v === 'string' ? v.trim() : ''))
    .filter(Boolean)
    .join(' ');
  const name =
    full ||
    (typeof body['name'] === 'string' ? body['name'].trim() : '') ||
    (typeof body['username'] === 'string' ? body['username'].trim() : '');
  return name ? name.slice(0, 120) : null;
}

function dataRows(body: Record<string, unknown> | null): Record<string, unknown>[] {
  return Array.isArray(body?.['data'])
    ? (body['data'] as Record<string, unknown>[])
    : [];
}

/** Follow Graph cursor pagination (bounded) for an edge path. */
async function listEdge(
  apps: InboxChannelApps,
  path: string,
  token: string,
): Promise<{ rows: Record<string, unknown>[]; error: string | null }> {
  const rows: Record<string, unknown>[] = [];
  let after: string | null = null;
  for (let page = 0; page < 10; page += 1) {
    const sep = path.includes('?') ? '&' : '?';
    const { body, error } = await tryGraphGet(
      apps,
      `${path}${sep}limit=100${after ? `&after=${encodeURIComponent(after)}` : ''}`,
      token,
    );
    if (!body) return { rows, error };
    rows.push(...dataRows(body));
    const paging = (body['paging'] ?? {}) as Record<string, unknown>;
    const cursors = (paging['cursors'] ?? {}) as Record<string, unknown>;
    after = paging['next'] && cursors['after'] ? String(cursors['after']) : null;
    if (!after) break;
  }
  return { rows, error: null };
}

interface DebugTokenInfo {
  userId: string | null;
  type: string | null;
  scopes: string[];
  granularTargets: Record<string, string[]>;
  error: string | null;
}

async function debugToken(
  apps: InboxChannelApps,
  token: string,
): Promise<DebugTokenInfo> {
  const appToken = `${apps.meta.appId ?? ''}|${apps.meta.appSecret ?? ''}`;
  const { body, error } = await tryGraphGet(
    apps,
    `/debug_token?input_token=${encodeURIComponent(token)}`,
    appToken,
  );
  const data = (body?.['data'] ?? {}) as Record<string, unknown>;
  const granularTargets: Record<string, string[]> = {};
  const granular = Array.isArray(data['granular_scopes'])
    ? (data['granular_scopes'] as Record<string, unknown>[])
    : [];
  for (const scope of granular) {
    const name = String(scope['scope'] ?? '');
    const targets = Array.isArray(scope['target_ids'])
      ? scope['target_ids'].map(String).filter(Boolean)
      : [];
    if (name && targets.length) granularTargets[name] = targets;
  }
  return {
    userId: data['user_id'] ? String(data['user_id']) : null,
    type: data['type'] ? String(data['type']) : null,
    scopes: Array.isArray(data['scopes']) ? data['scopes'].map(String) : [],
    granularTargets,
    error,
  };
}

function pageAccount(
  raw: Record<string, unknown>,
  fallbackToken: string,
  scopes: string[],
  source: string,
): ProviderAccount | null {
  if (!raw['id']) return null;
  const ig = (raw['instagram_business_account'] ?? null) as
    | Record<string, unknown>
    | null;
  return {
    externalAccountId: String(raw['id']),
    displayName: String(raw['name'] ?? raw['id']),
    // Prefer the Page token; a Login-for-Business BISU token can
    // also act on assigned Pages when Meta returns no Page token.
    accessToken: raw['access_token'] ? String(raw['access_token']) : fallbackToken,
    scopes,
    profilePictureUrl: pictureUrl(raw),
    metadata: {
      source,
      ...(ig?.['id']
        ? {
            instagramAccountId: String(ig['id']),
            instagramUsername: String(ig['username'] ?? ''),
            instagramProfilePictureUrl: httpUrl(ig['profile_picture_url']),
          }
        : {}),
    },
  };
}

/**
 * Resolve Messenger/Instagram accounts granted by a Facebook Login
 * for Business flow. The config_id decides token type + assets:
 * a user token lists Pages on /me/accounts, but a business
 * integration system user (BISU) token commonly returns an EMPTY
 * /me/accounts even though the person selected a Page/IG account —
 * the granted asset ids then live in debug_token granular_scopes
 * target_ids and/or the client business's owned/client assets.
 * Resolution therefore tries, in order: /me/accounts, granular
 * Page targets, business owned/client Pages, granular/business
 * Instagram targets. Every step is recorded in diagnostics (no
 * tokens) so an empty result explains exactly which step was empty.
 */
export async function metaResolveChannelAccounts(
  apps: InboxChannelApps,
  userToken: string,
  channel: 'MESSENGER' | 'INSTAGRAM',
): Promise<MetaChannelAccountsResult> {
  const steps: string[] = [];
  const debug = await debugToken(apps, userToken);
  steps.push(
    debug.error
      ? `debug_token failed: ${debug.error}`
      : `debug_token type=${debug.type ?? 'unknown'} scopes=[${debug.scopes.join(',')}]`,
  );
  const granted = debug.scopes.length
    ? debug.scopes
    : [...PAGE_SCOPES, ...IG_SCOPES];
  const pageScopes = granted.filter((s) => PAGE_SCOPES.includes(s));
  const accountScopes = pageScopes.length
    ? pageScopes
    : ['pages_messaging', 'pages_manage_metadata'];

  // User tokens: exchange short-lived -> long-lived first so Page
  // tokens derived from it do not expire within hours. BISU/system
  // tokens skip this (they are already long-lived/business-scoped).
  let token = userToken;
  if (debug.type === 'USER' || debug.type === null) {
    const qs = new URLSearchParams({
      grant_type: 'fb_exchange_token',
      client_id: apps.meta.appId ?? '',
      client_secret: apps.meta.appSecret ?? '',
      fb_exchange_token: userToken,
    });
    const { body, error } = await tryGraphGet(
      apps,
      `/oauth/access_token?${qs}`,
      userToken,
    );
    if (body?.['access_token']) {
      token = String(body['access_token']);
      steps.push('long-lived user token exchange: ok');
    } else {
      steps.push(`long-lived user token exchange: skipped (${error ?? 'no token'})`);
    }
  }

  const pages = new Map<string, ProviderAccount>();
  const addPage = (account: ProviderAccount | null) => {
    if (!account) return;
    const existing = pages.get(account.externalAccountId);
    // Prefer an entry carrying a real Page token / linked IG.
    if (
      !existing ||
      (existing.accessToken === token && account.accessToken !== token) ||
      (!existing.metadata?.['instagramAccountId'] &&
        account.metadata?.['instagramAccountId'])
    ) {
      pages.set(account.externalAccountId, {
        ...existing,
        ...account,
        metadata: { ...existing?.metadata, ...account.metadata },
      });
    }
  };

  const meAccounts = await listEdge(
    apps,
    `/me/accounts?fields=${PAGE_FIELDS}`,
    token,
  );
  steps.push(
    `/me/accounts: ${meAccounts.rows.length} page(s)${meAccounts.error ? ` (${meAccounts.error})` : ''}`,
  );
  for (const raw of meAccounts.rows) {
    addPage(pageAccount(raw, token, accountScopes, 'me/accounts'));
  }

  const granularPageIds = [
    ...new Set(PAGE_SCOPES.flatMap((s) => debug.granularTargets[s] ?? [])),
  ].filter((id) => !pages.has(id));
  steps.push(`granular page targets: ${granularPageIds.length} unresolved`);
  for (const pageId of granularPageIds) {
    const { body, error } = await tryGraphGet(
      apps,
      `/${pageId}?fields=${PAGE_FIELDS}`,
      token,
    );
    if (body) addPage(pageAccount(body, token, accountScopes, 'granular_scopes'));
    else steps.push(`granular page ${pageId}: ${error}`);
  }

  // Business assets (BISU token is scoped to the client business).
  let businessId: string | null = null;
  const me = await tryGraphGet(apps, '/me?fields=id,client_business_id', token);
  businessId = me.body?.['client_business_id']
    ? String(me.body['client_business_id'])
    : null;
  steps.push(
    businessId
      ? `client_business_id: ${businessId}`
      : `/me client_business_id: none${me.error ? ` (${me.error})` : ''}`,
  );
  const businessIgIds: string[] = [];
  if (businessId) {
    for (const edge of ['owned_pages', 'client_pages']) {
      const res = await listEdge(
        apps,
        `/${businessId}/${edge}?fields=${PAGE_FIELDS}`,
        token,
      );
      steps.push(
        `business ${edge}: ${res.rows.length} page(s)${res.error ? ` (${res.error})` : ''}`,
      );
      for (const raw of res.rows) {
        addPage(pageAccount(raw, token, accountScopes, `business/${edge}`));
      }
    }
    if (channel === 'INSTAGRAM') {
      for (const edge of ['owned_instagram_accounts', 'client_instagram_accounts']) {
        const res = await listEdge(
          apps,
          `/${businessId}/${edge}?fields=id,username,profile_picture_url`,
          token,
        );
        steps.push(
          `business ${edge}: ${res.rows.length}${res.error ? ` (${res.error})` : ''}`,
        );
        for (const raw of res.rows) {
          if (raw['id']) businessIgIds.push(String(raw['id']));
        }
      }
    }
  }

  const diagnostics: MetaAssetDiagnostics = {
    tokenType: debug.type,
    scopes: debug.scopes,
    granularTargets: debug.granularTargets,
    steps,
  };

  if (channel === 'MESSENGER') {
    steps.push(`resolved messenger pages: ${pages.size}`);
    return { accounts: [...pages.values()], diagnostics };
  }

  // Instagram: linked IG account per Page (send via Page token).
  const accounts: ProviderAccount[] = [];
  const seenIg = new Set<string>();
  for (const page of pages.values()) {
    const igId = page.metadata?.['instagramAccountId'];
    if (!igId || seenIg.has(String(igId))) continue;
    seenIg.add(String(igId));
    accounts.push({
      ...page,
      profilePictureUrl:
        httpUrl(page.metadata?.['instagramProfilePictureUrl']) ??
        page.profilePictureUrl ??
        null,
      externalAccountId: String(igId),
      displayName: String(page.metadata?.['instagramUsername'] || page.displayName),
      scopes: [...new Set([...accountScopes, ...granted.filter((s) => IG_SCOPES.includes(s))])],
      metadata: { ...page.metadata, pageId: page.externalAccountId },
    });
  }
  steps.push(`instagram linked via pages: ${accounts.length}`);

  // Direct IG grants (granular/business) with no Page linkage found:
  // resolve username; act with the granted token itself.
  const directIgIds = [
    ...new Set([
      ...IG_SCOPES.flatMap((s) => debug.granularTargets[s] ?? []),
      ...businessIgIds,
    ]),
  ].filter((id) => !seenIg.has(id));
  steps.push(`instagram direct targets: ${directIgIds.length} unresolved`);
  for (const igId of directIgIds) {
    const { body, error } = await tryGraphGet(
      apps,
      `/${igId}?fields=id,username,profile_picture_url`,
      token,
    );
    if (!body?.['id']) {
      steps.push(`instagram ${igId}: ${error ?? 'empty response'}`);
      continue;
    }
    seenIg.add(igId);
    accounts.push({
      externalAccountId: igId,
      displayName: String(body['username'] ?? igId),
      profilePictureUrl: httpUrl(body['profile_picture_url']),
      accessToken: token,
      scopes: granted.filter((s) => IG_SCOPES.includes(s)),
      metadata: {
        source: 'granular/business instagram',
        instagramAccountId: igId,
        instagramUsername: String(body['username'] ?? ''),
        pageId: null,
      },
    });
  }
  steps.push(`resolved instagram accounts: ${accounts.length}`);
  return { accounts, diagnostics };
}

/** Pages granted to the authorizing person, with Page access tokens. */
export async function metaListPages(
  apps: InboxChannelApps,
  userToken: string,
): Promise<ProviderAccount[]> {
  const { accounts } = await metaResolveChannelAccounts(apps, userToken, 'MESSENGER');
  return accounts;
}

export function metaDiagnosticsSummary(d: MetaAssetDiagnostics): string {
  const targets = Object.entries(d.granularTargets)
    .map(([scope, ids]) => `${scope}:${ids.length}`)
    .join(', ');
  return `token type ${d.tokenType ?? 'unknown'}; scopes [${d.scopes.join(', ') || 'none reported'}]; granular targets {${targets || 'none'}}; steps: ${d.steps.join(' | ')}`;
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

// Webhook subscribed_fields, audited against Meta's allowed lists
// (2026-12-13 production error: `messaging_reactions` is NOT a valid
// field on either surface — the reaction field is
// `message_reactions`; one invalid field rejects the whole
// subscribed_apps call, so no webhooks were subscribed at all).
// Messenger (Page edge) allows message_edits / messaging_handovers /
// messaging_referrals (plural). Instagram allows neither those
// plurals nor message_edits, and its allowed list (per the
// 2026-12-13 production subscribed_apps error) does NOT include
// messaging_handover either — referral is singular
// (messaging_referral) and reads are messaging_seen. Keep each list
// strictly inside its surface's allowed set;
// inbox-providers.spec.ts pins both lists.
export const MESSENGER_WEBHOOK_FIELDS =
  'messages,message_echoes,messaging_postbacks,message_deliveries,message_reads,message_reactions,message_edits,messaging_handovers,messaging_referrals,messaging_optins';
export const INSTAGRAM_WEBHOOK_FIELDS =
  'messages,messaging_seen,messaging_postbacks,message_reactions,messaging_referral,messaging_optins';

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
 * generic-template catalog, quick_replies, reply_to quote — the
 * caller composes `message`). Returns mid. Meta rejected
 * message.reply_to { mid } live as invalid on both Messenger and
 * Instagram (2026-12-15), so the caller falls back plain with
 * quote context on that rejection.
 */
export async function metaSendMessage(
  apps: InboxChannelApps,
  accountId: string,
  token: string,
  recipientId: string,
  message: Record<string, unknown>,
  replyToMid?: string | null,
  opts?: { humanAgent?: boolean; omitMessagingType?: boolean },
): Promise<string> {
  const body = await metaPost(apps, accountId, token, 'messages', {
    recipient: { id: recipientId },
    // Human Agent: manual staff reply 24h-7d after customer's last
    // message (Messenger + Instagram). Inside 24h plain RESPONSE.
    ...(opts?.humanAgent
      ? { messaging_type: 'MESSAGE_TAG', tag: 'HUMAN_AGENT' }
      : opts?.omitMessagingType
        ? {}
        : { messaging_type: 'RESPONSE' }),
    message,
    // reply_to is a TOP-LEVEL sibling of message (like recipient /
    // messaging_type), not a key inside message — inside message
    // Meta rejects it live: (#100) Invalid keys "reply_to" were
    // found in param "message" (2026-12-15, Messenger + Instagram).
    ...(replyToMid ? { reply_to: { mid: replyToMid } } : {}),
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
 * React / unreact on Messenger or Instagram: sender_action
 * react/unreact with payload { message_id, reaction: <emoji> }.
 * Both surfaces accept an arbitrary emoji (verified against current
 * Meta docs 2026-12-15; the old Instagram love-only restriction was
 * stale and rejected every other staff reaction). A heart still
 * maps to the named 'love' reaction Instagram documents. Empty
 * emoji = unreact.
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
  if (channel === 'INSTAGRAM' && ['❤️', '❤', '♥️', '♥'].includes(emoji)) {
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

/** Session info Meta posts to the opener during Embedded Signup. */
export interface WhatsAppSignupSession {
  wabaId?: string | null;
  phoneNumberId?: string | null;
  businessId?: string | null;
}

/**
 * WhatsApp: list WABAs + phone numbers for the BISU token.
 *
 * Discovery order (each step recorded in diagnostics):
 * 1. Embedded Signup session info (waba_id / phone_number_id /
 *    business_id captured from the WA_EMBEDDED_SIGNUP postMessage) —
 *    the authoritative source. The redirect-dialog flow cannot
 *    capture it, and granular_scopes target_ids are frequently EMPTY
 *    on the BISU token, which previously discovered 0 WABAs.
 * 2. debug_token granular target_ids (all scopes, not only
 *    whatsapp_business_*).
 * 3. Every candidate id tried as a business: owned + client
 *    WhatsApp business accounts edges.
 * 4. debug_token user_id / me businesses -> owned + client WABAs.
 */
export async function whatsappResolveNumbers(
  appsIn: InboxChannelApps,
  token: string,
  session?: WhatsAppSignupSession | string,
): Promise<MetaChannelAccountsResult> {
  // Latest Graph (v27 current, v26 in Meta samples Dec 2026); console
  // may still pin v21 which predates the Messaging-account model and
  // hides current edges. Floor WhatsApp resolution at v24.
  const cur = graphVersion(appsIn);
  const apps: InboxChannelApps =
    Number(cur.slice(1).split('.')[0]) >= 24
      ? appsIn
      : { ...appsIn, meta: { ...appsIn.meta, graphVersion: 'v24.0' } };
  const sess: WhatsAppSignupSession =
    typeof session === 'string' ? { wabaId: session } : (session ?? {});
  const steps: string[] = [`graph ${graphVersion(apps)}`];
  const debug = await debugToken(apps, token);
  steps.push(
    debug.error
      ? `debug_token failed: ${debug.error}`
      : `debug_token type=${debug.type ?? 'unknown'} scopes=[${debug.scopes.join(',')}]`,
  );
  const accounts: ProviderAccount[] = [];
  const seen = new Set<string>();
  const addAccount = (num: Record<string, unknown>, waba: string) => {
    const id = num['id'] ? String(num['id']) : '';
    if (!id || seen.has(id)) return;
    seen.add(id);
    accounts.push({
      externalAccountId: id,
      displayName: String(num['verified_name'] ?? num['display_phone_number'] ?? id),
      accessToken: token,
      scopes: ['whatsapp_business_messaging', 'whatsapp_business_management'],
      metadata: {
        wabaId: waba,
        displayPhoneNumber: String(num['display_phone_number'] ?? ''),
        status: String(num['status'] ?? ''),
        codeVerificationStatus: String(num['code_verification_status'] ?? ''),
        ...(sess.businessId ? { businessId: String(sess.businessId) } : {}),
      },
    });
  };
  // A (#100) nonexisting-field error means the requested field/edge is
  // not visible on that object type for this token/version — retry
  // once with no fields (Meta default field set) before giving up.
  const listWithFallback = async (base: string, fields: string) => {
    let res = await listEdge(apps, `${base}?fields=${fields}`, token);
    if (res.error && /nonexisting field/i.test(res.error)) {
      steps.push(`${base}: field error, retrying default fields`);
      res = await listEdge(apps, base, token);
    }
    return res;
  };
  const PHONE_FIELDS =
    'id,display_phone_number,verified_name,code_verification_status,status';
  const triedWaba = new Set<string>();
  const tryWaba = async (waba: string, source: string) => {
    if (!waba || triedWaba.has(waba)) return;
    triedWaba.add(waba);
    const res = await listWithFallback(`/${waba}/phone_numbers`, PHONE_FIELDS);
    steps.push(
      `${source} ${waba} phone_numbers: ${res.rows.length}${res.error ? ` (${res.error})` : ''}`,
    );
    for (const num of res.rows) addAccount(num, waba);
  };

  const granularWa = [
    ...new Set(
      ['whatsapp_business_management', 'whatsapp_business_messaging'].flatMap(
        (sc) => debug.granularTargets[sc] ?? [],
      ),
    ),
  ];
  const candidates = new Set<string>([
    ...(sess.businessId ? [String(sess.businessId)] : []),
    ...Object.values(debug.granularTargets).flat(),
  ]);
  steps.push(
    `session waba=${sess.wabaId ?? 'none'} phone=${sess.phoneNumberId ?? 'none'} business=${sess.businessId ?? 'none'}; granular whatsapp targets=${granularWa.length} candidates=${candidates.size}`,
  );

  // 1. Session waba_id / messaging_account_ids — authoritative.
  if (sess.wabaId) await tryWaba(String(sess.wabaId), 'session WABA');
  // 2. debug_token granular whatsapp target_ids: per Meta docs these
  //    are the WABA (Messaging account) ids the BISU token reaches.
  //    Live shape varies (business portfolio id seen 2026-12-14), so
  //    try as WABA first, business resolution below if that fails.
  for (const id of granularWa) {
    if (accounts.length) break;
    await tryWaba(id, 'granular-as-WABA');
  }
  // 3. Business portfolio edges. owned_* = WABAs the portfolio owns,
  //    client_* = WABAs shared WITH that portfolio (partner side).
  //    Portfolio calls normally need business_management; a BISU token
  //    often gets (#100) nonexisting field here — recorded, not fatal.
  if (!accounts.length) {
    const businessIds = new Set<string>(candidates);
    for (const path of [
      ...(debug.userId ? [`/${debug.userId}/businesses`] : []),
      '/me/businesses',
    ]) {
      const { rows, error } = await listWithFallback(path, 'id,name');
      steps.push(`${path}: ${rows.length}${error ? ` (${error})` : ''}`);
      for (const r of rows) if (r['id']) businessIds.add(String(r['id']));
      if (rows.length) break;
    }
    for (const biz of businessIds) {
      if (accounts.length) break;
      for (const edge of [
        'owned_whatsapp_business_accounts',
        'client_whatsapp_business_accounts',
      ]) {
        const { rows, error } = await listWithFallback(
          `/${biz}/${edge}`,
          'id,name',
        );
        steps.push(
          `business ${biz} ${edge}: ${rows.length}${error ? ` (${error})` : ''}`,
        );
        for (const r of rows) if (r['id']) await tryWaba(String(r['id']), edge);
        if (accounts.length) break;
      }
    }
  }
  // 4. Node probe: a WABA node exposes owner_business_info; if a
  //    candidate is a WABA under another shape, phone_numbers above
  //    already covered it — probe only for diagnostics clarity.
  if (!accounts.length) {
    for (const cand of candidates) {
      const { body, error } = await tryGraphGet(
        apps,
        `/${cand}?fields=id,name,owner_business_info`,
        token,
      );
      steps.push(
        `candidate ${cand} node: ${body ? `name=${String(body['name'] ?? '-')} owner=${body['owner_business_info'] ? 'yes' : 'no'}` : error}`,
      );
      if (body?.['owner_business_info']) await tryWaba(cand, 'probed WABA');
      if (accounts.length) break;
    }
  }
  // 5. Session phone id is authoritative even if listing failed.
  if (sess.phoneNumberId && !seen.has(String(sess.phoneNumberId))) {
    let { body, error } = await tryGraphGet(
      apps,
      `/${sess.phoneNumberId}?fields=${PHONE_FIELDS}`,
      token,
    );
    if (!body && error && /nonexisting field/i.test(error)) {
      ({ body, error } = await tryGraphGet(
        apps,
        `/${sess.phoneNumberId}`,
        token,
      ));
    }
    steps.push(`session phone lookup: ${body ? 'ok' : error}`);
    addAccount(
      body ?? { id: String(sess.phoneNumberId) },
      String(sess.wabaId ?? granularWa[0] ?? ''),
    );
  }
  // WhatsApp business profile picture per number (best-effort).
  await Promise.all(
    accounts.map(async (account) => {
      account.profilePictureUrl = await fetchChannelProfilePicture(
        apps, 'WHATSAPP', account.externalAccountId, token,
      );
    }),
  );
  steps.push(`resolved whatsapp numbers: ${accounts.length}`);
  return {
    accounts,
    diagnostics: {
      tokenType: debug.type,
      scopes: debug.scopes,
      granularTargets: debug.granularTargets,
      steps,
    },
  };
}

export async function whatsappListNumbers(
  apps: InboxChannelApps,
  token: string,
  session?: WhatsAppSignupSession | string,
): Promise<ProviderAccount[]> {
  const { accounts } = await whatsappResolveNumbers(apps, token, session);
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

/**
 * Current provider profile picture for an already-connected account
 * (backfill + refresh; Boss 2026-12-16: already-connected accounts
 * must show their Page/IG/WhatsApp/TikTok picture too, not only new
 * connects). Best-effort: any provider error returns null.
 */
export async function fetchChannelProfilePicture(
  apps: InboxChannelApps,
  channel: string,
  externalAccountId: string,
  token: string,
): Promise<string | null> {
  const id = encodeURIComponent(externalAccountId);
  if (channel === 'MESSENGER') {
    const { body } = await tryGraphGet(apps, `/${id}?fields=picture{url}`, token);
    return body ? pictureUrl(body) : null;
  }
  if (channel === 'INSTAGRAM') {
    const { body } = await tryGraphGet(
      apps, `/${id}?fields=profile_picture_url`, token,
    );
    return body ? httpUrl(body['profile_picture_url']) : null;
  }
  if (channel === 'WHATSAPP') {
    const { body } = await tryGraphGet(
      apps,
      `/${id}/whatsapp_business_profile?fields=profile_picture_url`,
      token,
    );
    const row = dataRows(body)[0];
    return row ? httpUrl(row['profile_picture_url']) : null;
  }
  if (channel === 'TIKTOK') {
    return (await tiktokUserProfile(token)).avatarUrl;
  }
  return null;
}

async function tiktokUserProfile(
  token: string,
): Promise<{ displayName: string | null; avatarUrl: string | null }> {
  try {
    const body = await jsonFetch(
      'https://open.tiktokapis.com/v2/user/info/?fields=avatar_url,display_name',
      { method: 'GET', headers: { authorization: `Bearer ${token}` } },
    );
    const user = ((body['data'] as Record<string, unknown>)?.['user'] ??
      {}) as Record<string, unknown>;
    return {
      displayName:
        typeof user['display_name'] === 'string' && user['display_name']
          ? user['display_name']
          : null,
      avatarUrl: httpUrl(user['avatar_url']),
    };
  } catch {
    return { displayName: null, avatarUrl: null };
  }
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
  const profile = await tiktokUserProfile(token);
  return {
    externalAccountId: openId,
    displayName: profile.displayName ?? 'TikTok Business',
    profilePictureUrl: profile.avatarUrl,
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
