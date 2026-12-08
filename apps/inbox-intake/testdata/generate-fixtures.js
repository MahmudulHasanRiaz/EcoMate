#!/usr/bin/env node
/*
 * Regenerates the cross-language fixtures in this directory using the
 * NODE implementations, so the Go tests verify against bytes Node
 * actually produces (not Go re-deriving its own expectations):
 *
 *   ticket/socket-ticket.json  — sign() from
 *     apps/backend/src/inbox/inbox-state.ts (base64url JSON +
 *     base64url HMAC-SHA256), field order as signInboxSocketTicket.
 *   emitter/frame.json         — @socket.io/redis-emitter's frame:
 *     notepack.io encode(["emitter", {type:2, data:[name, payload],
 *     nsp:"/inbox"}, {rooms, flags:{}, except:[]}]) — the exact
 *     construction in the emitter's BroadcastOperator.emit().
 *   aes256gcm/token.json       — EncryptionService format from
 *     apps/backend/src/common/utils/encryption.ts:
 *     hex(iv16) + ":" + hex(tag16) + ":" + hex(ciphertext),
 *     AES-256-GCM, no AAD, key = 32-byte hex.
 *   webhooks/*.json + manifest — synthetic provider payloads shaped
 *     after inbox-webhooks.controller.ts / the Go parsers. Written
 *     by hand below; this script just emits them deterministically.
 *
 * ALL data is synthetic: fixed test secret/key/IV, fake ids, fake
 * phone numbers. Never put a real secret, token or customer payload
 * in here. The ticket `exp` is deliberately far-future (2100) so the
 * fixture does not rot; it is not a usable credential anywhere
 * because the signing secret is the published synthetic one below.
 *
 * Usage (from repo root, needs root node_modules for notepack.io):
 *   node apps/inbox-intake/testdata/generate-fixtures.js
 * Output is deterministic: re-running must produce no diff. If it
 * does, a Node-side contract changed — update the Go side + tests in
 * the same change, do not just commit the new bytes.
 */
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const here = __dirname;
const repoRoot = path.resolve(here, '..', '..', '..');
const notepack = require(path.join(repoRoot, 'node_modules', 'notepack.io'));

function writeJson(rel, value) {
  const file = path.join(here, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
  console.log('wrote', rel);
}

// ---------------------------------------------------------------- ticket
const TICKET_SECRET = 'synthetic-fixture-ticket-secret-do-not-use';
const FAR_FUTURE_EXP = 4102444800000; // 2100-01-01T00:00:00Z, epoch ms
const EXPIRED_EXP = 1577836800000; // 2020-01-01T00:00:00Z, epoch ms

function signTicket(claims) {
  // inbox-state.ts sign(): body = base64url(JSON), mac over the body.
  const body = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url');
  const mac = crypto.createHmac('sha256', TICKET_SECRET).update(body).digest('base64url');
  return `${body}.${mac}`;
}

const adminClaims = {
  kind: 'inbox-socket',
  tenantId: 'tenant-fixture-1',
  actor: 'admin',
  userId: 'user-fixture-1',
  permissions: ['view_inbox', 'create_inbox'],
  nonce: '00000000-0000-4000-8000-000000000001',
  exp: FAR_FUTURE_EXP,
};
const visitorClaims = {
  kind: 'inbox-socket',
  tenantId: 'tenant-fixture-1',
  actor: 'visitor',
  conversationId: 'conv-fixture-1',
  nonce: '00000000-0000-4000-8000-000000000002',
  exp: FAR_FUTURE_EXP,
};
const expiredClaims = { ...visitorClaims, nonce: '00000000-0000-4000-8000-000000000003', exp: EXPIRED_EXP };

writeJson('ticket/socket-ticket.json', {
  description:
    'Node-signed inbox socket tickets (inbox-state.ts signInboxSocketTicket). ' +
    'Synthetic secret; exp far-future so the fixture does not rot. ' +
    'Go must verify admin+visitor and reject expired.',
  secret: TICKET_SECRET,
  admin: { claims: adminClaims, token: signTicket(adminClaims) },
  visitor: { claims: visitorClaims, token: signTicket(visitorClaims) },
  expired: { claims: expiredClaims, token: signTicket(expiredClaims) },
});

// ---------------------------------------------------------------- emitter
function realtimeMessage(overrides) {
  // Node realtimeMessage() output shape (inbox-events.service.ts):
  // every allow-listed key present, nulls included.
  return {
    id: 'msg-fixture-1',
    conversationId: 'conv-fixture-1',
    direction: 'INBOUND',
    body: 'Synthetic fixture message',
    status: 'RECEIVED',
    mediaStatus: 'ACTIVE',
    mediaExpiredAt: null,
    senderUserId: null,
    senderName: 'Synthetic Customer',
    senderRole: 'customer',
    clientMessageId: null,
    replyToMessageId: null,
    quoted: null,
    attachment: null,
    catalog: null,
    catalogOrder: null,
    createdAt: '2026-12-08T00:00:00.000Z',
    ...overrides,
  };
}

function emitterFrame(name, event, rooms) {
  // @socket.io/redis-emitter BroadcastOperator.emit(): packet type 2
  // (socket.io-parser PacketType.EVENT), opts {rooms, flags, except}.
  const packet = { type: 2, data: [name, event], nsp: '/inbox' };
  const opts = { rooms, flags: {}, except: [] };
  const frame = notepack.encode(['emitter', packet, opts]);
  const channel =
    'socket.io#/inbox#' + (rooms.length === 1 ? rooms[0] + '#' : '');
  return { name, channel, rooms, event, frameBase64: Buffer.from(frame).toString('base64') };
}

const messageEvent = {
  id: 'evt-fixture-1',
  type: 'inbox.message',
  tenantId: 'tenant-fixture-1',
  conversationId: 'conv-fixture-1',
  channel: 'MESSENGER',
  message: realtimeMessage({}),
  at: '2026-12-08T00:00:01.000Z',
};
const internalNoteEvent = {
  id: 'evt-fixture-2',
  type: 'inbox.message',
  tenantId: 'tenant-fixture-1',
  conversationId: 'conv-fixture-1',
  channel: 'MESSENGER',
  message: realtimeMessage({
    id: 'msg-fixture-2',
    direction: 'INTERNAL_NOTE',
    body: 'Synthetic internal note',
    status: 'RECORDED',
    senderUserId: 'user-fixture-1',
    senderName: 'Synthetic Staff',
    senderRole: 'staff',
  }),
  at: '2026-12-08T00:00:02.000Z',
};

writeJson('emitter/frame.json', {
  description:
    'Node @socket.io/redis-emitter msgpack frames (notepack.io). Go must ' +
    'decode these and produce a structurally identical frame for the same ' +
    'event (map key order may differ; decoded structure must not). The ' +
    'internal-note frame must target the admin room only.',
  frames: [
    emitterFrame('inbox.message', messageEvent, [
      'tenant:tenant-fixture-1:conversation:conv-fixture-1',
    ]),
    emitterFrame('inbox.message', internalNoteEvent, [
      'tenant:tenant-fixture-1:admin',
    ]),
  ],
});

// ---------------------------------------------------------------- AES-GCM
const AES_KEY_HEX =
  '000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f';
const AES_IV_HEX = 'a0a1a2a3a4a5a6a7a8a9aaabacadaeaf'; // 16 bytes, Node ivLength
const AES_PLAINTEXT = 'synthetic-provider-access-token-fixture-only';

const cipher = crypto.createCipheriv(
  'aes-256-gcm',
  Buffer.from(AES_KEY_HEX, 'hex'),
  Buffer.from(AES_IV_HEX, 'hex'),
);
let ciphertextHex = cipher.update(AES_PLAINTEXT, 'utf8', 'hex');
ciphertextHex += cipher.final('hex');
const authTagHex = cipher.getAuthTag().toString('hex');

writeJson('aes256gcm/token.json', {
  description:
    'Node EncryptionService ciphertext (apps/backend/src/common/utils/' +
    'encryption.ts): hex(iv16):hex(tag16):hex(ciphertext), AES-256-GCM, ' +
    'no AAD, key is 64 hex chars. Synthetic key/IV/plaintext. This is ' +
    'the format Go must decrypt for provider tokens (accessTokenEnc) ' +
    'in the send path.',
  keyHex: AES_KEY_HEX,
  ivHex: AES_IV_HEX,
  authTagHex,
  ciphertextHex,
  stored: `${AES_IV_HEX}:${authTagHex}:${ciphertextHex}`,
  plaintext: AES_PLAINTEXT,
});

// ---------------------------------------------------------------- webhooks
// Synthetic provider payloads. Shapes follow what
// inbox-webhooks.controller.ts reads and what the Go parsers parse;
// fields neither side reads are kept only where a real payload would
// carry them (timestamps, recipient) to stay realistic for replay.
// `expected` is asserted by internal/ingest fixture tests — keep it
// in sync with parser behaviour, including current gaps (postbacks,
// read watermarks and media bodies are NOT turned into messages
// today; the corpus pins that behaviour so Step 1+ changes it
// deliberately, with a manifest update).
const TS = 1780000000; // fixed synthetic epoch seconds

const corpus = [
  {
    file: 'meta-messenger-text.json',
    provider: 'meta',
    description: 'Messenger text message',
    payload: {
      object: 'page',
      entry: [
        {
          id: 'page-fixture-1',
          time: TS,
          messaging: [
            {
              sender: { id: 'psid-fixture-1' },
              recipient: { id: 'page-fixture-1' },
              timestamp: TS * 1000,
              message: { mid: 'mid.fixture.1', text: 'Synthetic hello' },
            },
          ],
        },
      ],
    },
    expected: {
      events: [
        { channel: 'MESSENGER', accountId: 'page-fixture-1', senderId: 'psid-fixture-1', mid: 'mid.fixture.1', text: 'Synthetic hello', isEcho: false, deliveryMids: [] },
      ],
    },
  },
  {
    file: 'meta-messenger-duplicate.json',
    provider: 'meta',
    description: 'Same Messenger message delivered twice in one batch (dedupe input)',
    payload: {
      object: 'page',
      entry: [
        {
          id: 'page-fixture-1',
          time: TS,
          messaging: [
            {
              sender: { id: 'psid-fixture-1' },
              recipient: { id: 'page-fixture-1' },
              timestamp: TS * 1000,
              message: { mid: 'mid.fixture.dup', text: 'Synthetic duplicate' },
            },
            {
              sender: { id: 'psid-fixture-1' },
              recipient: { id: 'page-fixture-1' },
              timestamp: TS * 1000,
              message: { mid: 'mid.fixture.dup', text: 'Synthetic duplicate' },
            },
          ],
        },
      ],
    },
    expected: {
      events: [
        { channel: 'MESSENGER', accountId: 'page-fixture-1', senderId: 'psid-fixture-1', mid: 'mid.fixture.dup', text: 'Synthetic duplicate', isEcho: false, deliveryMids: [] },
        { channel: 'MESSENGER', accountId: 'page-fixture-1', senderId: 'psid-fixture-1', mid: 'mid.fixture.dup', text: 'Synthetic duplicate', isEcho: false, deliveryMids: [] },
      ],
      ingestOnce: true,
    },
  },
  {
    file: 'meta-messenger-attachment.json',
    provider: 'meta',
    description: 'Messenger image attachment, no text (body falls back to [attachment] at ingest)',
    payload: {
      object: 'page',
      entry: [
        {
          id: 'page-fixture-1',
          time: TS,
          messaging: [
            {
              sender: { id: 'psid-fixture-1' },
              recipient: { id: 'page-fixture-1' },
              timestamp: TS * 1000,
              message: {
                mid: 'mid.fixture.media',
                attachments: [
                  { type: 'image', payload: { url: 'https://example.invalid/synthetic.jpg' } },
                ],
              },
            },
          ],
        },
      ],
    },
    expected: {
      events: [
        { channel: 'MESSENGER', accountId: 'page-fixture-1', senderId: 'psid-fixture-1', mid: 'mid.fixture.media', text: '', isEcho: false, deliveryMids: [] },
      ],
    },
  },
  {
    file: 'meta-messenger-echo.json',
    provider: 'meta',
    description: 'Messenger echo of a page-sent message (must be skipped at ingest)',
    payload: {
      object: 'page',
      entry: [
        {
          id: 'page-fixture-1',
          time: TS,
          messaging: [
            {
              sender: { id: 'page-fixture-1' },
              recipient: { id: 'psid-fixture-1' },
              timestamp: TS * 1000,
              message: { mid: 'mid.fixture.echo', is_echo: true, text: 'Synthetic echo' },
            },
          ],
        },
      ],
    },
    expected: {
      events: [
        { channel: 'MESSENGER', accountId: 'page-fixture-1', senderId: 'page-fixture-1', mid: 'mid.fixture.echo', text: 'Synthetic echo', isEcho: true, deliveryMids: [] },
      ],
    },
  },
  {
    file: 'meta-messenger-postback.json',
    provider: 'meta',
    description: 'Messenger postback (button tap). Current Node+Go: no message is ingested; corpus pins the drop.',
    payload: {
      object: 'page',
      entry: [
        {
          id: 'page-fixture-1',
          time: TS,
          messaging: [
            {
              sender: { id: 'psid-fixture-1' },
              recipient: { id: 'page-fixture-1' },
              timestamp: TS * 1000,
              postback: { title: 'Synthetic Button', payload: 'SYNTHETIC_PAYLOAD' },
            },
          ],
        },
      ],
    },
    expected: {
      events: [
        { channel: 'MESSENGER', accountId: 'page-fixture-1', senderId: 'psid-fixture-1', mid: '', text: '', isEcho: false, deliveryMids: [] },
      ],
    },
  },
  {
    file: 'meta-messenger-delivery-read.json',
    provider: 'meta',
    description: 'Messenger delivery receipts (mids) + read watermark (watermark is not per-message; recorded nowhere today)',
    payload: {
      object: 'page',
      entry: [
        {
          id: 'page-fixture-1',
          time: TS,
          messaging: [
            {
              sender: { id: 'psid-fixture-1' },
              recipient: { id: 'page-fixture-1' },
              delivery: { mids: ['mid.fixture.out.1', 'mid.fixture.out.2'], watermark: TS * 1000 },
            },
            {
              sender: { id: 'psid-fixture-1' },
              recipient: { id: 'page-fixture-1' },
              read: { watermark: TS * 1000 },
            },
          ],
        },
      ],
    },
    expected: {
      events: [
        { channel: 'MESSENGER', accountId: 'page-fixture-1', senderId: 'psid-fixture-1', mid: '', text: '', isEcho: false, deliveryMids: ['mid.fixture.out.1', 'mid.fixture.out.2'] },
        { channel: 'MESSENGER', accountId: 'page-fixture-1', senderId: 'psid-fixture-1', mid: '', text: '', isEcho: false, deliveryMids: [] },
      ],
    },
  },
  {
    file: 'meta-instagram-text.json',
    provider: 'meta',
    description: 'Instagram DM text message',
    payload: {
      object: 'instagram',
      entry: [
        {
          id: 'ig-fixture-1',
          time: TS,
          messaging: [
            {
              sender: { id: 'igsid-fixture-1' },
              recipient: { id: 'ig-fixture-1' },
              timestamp: TS * 1000,
              message: { mid: 'mid.fixture.ig.1', text: 'Synthetic IG hello' },
            },
          ],
        },
      ],
    },
    expected: {
      events: [
        { channel: 'INSTAGRAM', accountId: 'ig-fixture-1', senderId: 'igsid-fixture-1', mid: 'mid.fixture.ig.1', text: 'Synthetic IG hello', isEcho: false, deliveryMids: [] },
      ],
    },
  },
  {
    file: 'whatsapp-text.json',
    provider: 'whatsapp',
    description: 'WhatsApp text message with contact profile name',
    payload: {
      object: 'whatsapp_business_account',
      entry: [
        {
          id: 'waba-fixture-1',
          changes: [
            {
              field: 'messages',
              value: {
                messaging_product: 'whatsapp',
                metadata: { display_phone_number: '8801700000000', phone_number_id: 'pn-fixture-1' },
                contacts: [{ profile: { name: 'Synthetic Customer' }, wa_id: '8801700000001' }],
                messages: [
                  {
                    from: '8801700000001',
                    id: 'wamid.fixture.1',
                    timestamp: String(TS),
                    type: 'text',
                    text: { body: 'Synthetic WhatsApp hello' },
                  },
                ],
              },
            },
          ],
        },
      ],
    },
    expected: {
      changes: [
        {
          phoneNumberId: 'pn-fixture-1',
          messages: [
            { from: '8801700000001', id: 'wamid.fixture.1', type: 'text', text: 'Synthetic WhatsApp hello', profileName: 'Synthetic Customer' },
          ],
          statuses: [],
        },
      ],
    },
  },
  {
    file: 'whatsapp-media-image.json',
    provider: 'whatsapp',
    description: 'WhatsApp image message with caption (caption is not read today; body falls back to [image] at ingest)',
    payload: {
      object: 'whatsapp_business_account',
      entry: [
        {
          id: 'waba-fixture-1',
          changes: [
            {
              field: 'messages',
              value: {
                messaging_product: 'whatsapp',
                metadata: { display_phone_number: '8801700000000', phone_number_id: 'pn-fixture-1' },
                contacts: [{ profile: { name: 'Synthetic Customer' }, wa_id: '8801700000001' }],
                messages: [
                  {
                    from: '8801700000001',
                    id: 'wamid.fixture.media',
                    timestamp: String(TS),
                    type: 'image',
                    image: { id: 'media-fixture-1', mime_type: 'image/jpeg', caption: 'Synthetic caption' },
                  },
                ],
              },
            },
          ],
        },
      ],
    },
    expected: {
      changes: [
        {
          phoneNumberId: 'pn-fixture-1',
          messages: [
            { from: '8801700000001', id: 'wamid.fixture.media', type: 'image', text: '', profileName: 'Synthetic Customer' },
          ],
          statuses: [],
        },
      ],
    },
  },
  {
    file: 'whatsapp-statuses.json',
    provider: 'whatsapp',
    description: 'WhatsApp statuses: sent/delivered/read/failed (failed carries an error title)',
    payload: {
      object: 'whatsapp_business_account',
      entry: [
        {
          id: 'waba-fixture-1',
          changes: [
            {
              field: 'messages',
              value: {
                messaging_product: 'whatsapp',
                metadata: { display_phone_number: '8801700000000', phone_number_id: 'pn-fixture-1' },
                statuses: [
                  { id: 'wamid.fixture.out.1', status: 'sent', timestamp: String(TS), recipient_id: '8801700000001' },
                  { id: 'wamid.fixture.out.1', status: 'delivered', timestamp: String(TS), recipient_id: '8801700000001' },
                  { id: 'wamid.fixture.out.1', status: 'read', timestamp: String(TS), recipient_id: '8801700000001' },
                  {
                    id: 'wamid.fixture.out.2',
                    status: 'failed',
                    timestamp: String(TS),
                    recipient_id: '8801700000001',
                    errors: [{ code: 131000, title: 'Synthetic failure' }],
                  },
                ],
              },
            },
          ],
        },
      ],
    },
    expected: {
      changes: [
        {
          phoneNumberId: 'pn-fixture-1',
          messages: [],
          statuses: [
            { id: 'wamid.fixture.out.1', status: 'sent', mapped: 'SENT', error: '' },
            { id: 'wamid.fixture.out.1', status: 'delivered', mapped: 'DELIVERED', error: '' },
            { id: 'wamid.fixture.out.1', status: 'read', mapped: 'READ', error: '' },
            { id: 'wamid.fixture.out.2', status: 'failed', mapped: 'FAILED', error: 'Synthetic failure' },
          ],
        },
      ],
    },
  },
  {
    file: 'whatsapp-duplicate.json',
    provider: 'whatsapp',
    description: 'Same WhatsApp message delivered twice in one change (dedupe input)',
    payload: {
      object: 'whatsapp_business_account',
      entry: [
        {
          id: 'waba-fixture-1',
          changes: [
            {
              field: 'messages',
              value: {
                messaging_product: 'whatsapp',
                metadata: { display_phone_number: '8801700000000', phone_number_id: 'pn-fixture-1' },
                contacts: [{ profile: { name: 'Synthetic Customer' }, wa_id: '8801700000001' }],
                messages: [
                  {
                    from: '8801700000001',
                    id: 'wamid.fixture.dup',
                    timestamp: String(TS),
                    type: 'text',
                    text: { body: 'Synthetic duplicate' },
                  },
                  {
                    from: '8801700000001',
                    id: 'wamid.fixture.dup',
                    timestamp: String(TS),
                    type: 'text',
                    text: { body: 'Synthetic duplicate' },
                  },
                ],
              },
            },
          ],
        },
      ],
    },
    expected: {
      changes: [
        {
          phoneNumberId: 'pn-fixture-1',
          messages: [
            { from: '8801700000001', id: 'wamid.fixture.dup', type: 'text', text: 'Synthetic duplicate', profileName: 'Synthetic Customer' },
            { from: '8801700000001', id: 'wamid.fixture.dup', type: 'text', text: 'Synthetic duplicate', profileName: 'Synthetic Customer' },
          ],
          statuses: [],
        },
      ],
      ingestOnce: true,
    },
  },
  {
    file: 'tiktok-text.json',
    provider: 'tiktok',
    description: 'TikTok im_receive_msg text message',
    payload: {
      event: 'im_receive_msg',
      data: {
        business_id: 'biz-fixture-1',
        conversation_id: 'tt-conv-fixture-1',
        message_id: 'tt-msg-fixture-1',
        text: { body: 'Synthetic TikTok hello' },
      },
    },
    expected: {
      ok: true,
      message: { businessId: 'biz-fixture-1', conversationId: 'tt-conv-fixture-1', messageId: 'tt-msg-fixture-1', body: 'Synthetic TikTok hello' },
    },
  },
  {
    file: 'tiktok-duplicate.json',
    provider: 'tiktok',
    description: 'TikTok im_receive_msg replayed verbatim (same message_id; dedupe input — replay is a second POST of this body)',
    payload: {
      event: 'im_receive_msg',
      data: {
        business_id: 'biz-fixture-1',
        conversation_id: 'tt-conv-fixture-1',
        message_id: 'tt-msg-fixture-dup',
        text: { body: 'Synthetic duplicate' },
      },
    },
    expected: {
      ok: true,
      message: { businessId: 'biz-fixture-1', conversationId: 'tt-conv-fixture-1', messageId: 'tt-msg-fixture-dup', body: 'Synthetic duplicate' },
      ingestOnce: true,
    },
  },
  {
    file: 'tiktok-no-text.json',
    provider: 'tiktok',
    description:
      'TikTok im_receive_msg with no text body (media-shaped). Shape beyond the fields the parser reads is UNVERIFIED against real TikTok payloads; body falls back to [message] at ingest.',
    payload: {
      event: 'im_receive_msg',
      data: {
        business_id: 'biz-fixture-1',
        conversation_id: 'tt-conv-fixture-1',
        message_id: 'tt-msg-fixture-media',
      },
    },
    expected: {
      ok: true,
      message: { businessId: 'biz-fixture-1', conversationId: 'tt-conv-fixture-1', messageId: 'tt-msg-fixture-media', body: '' },
    },
  },
  {
    file: 'tiktok-non-message-event.json',
    provider: 'tiktok',
    description: 'TikTok non-message event (must not parse as a message)',
    payload: {
      event: 'synthetic_other_event',
      data: { business_id: 'biz-fixture-1' },
    },
    expected: { ok: false },
  },
];

for (const item of corpus) {
  writeJson(path.join('webhooks', item.file), item.payload);
}
writeJson('webhooks/manifest.json', {
  description:
    'Synthetic webhook corpus. Each file is the raw provider POST body; ' +
    'expected is what the Go parsers must produce today (including ' +
    'current drops: postbacks, read watermarks, media captions). ' +
    'ingestOnce means replaying the parsed messages through ' +
    'IngestInbound must store exactly one message.',
  corpus: corpus.map(({ file, provider, description, expected }) => ({
    file,
    provider,
    description,
    expected,
  })),
});
