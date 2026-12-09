# Cross-language fixtures (Round 2 Step 0)

In-tree replacements for the old `/tmp` one-off cross-language proofs.
Every fixture is **synthetic** — fixed test secret/key/IV, fake ids,
fake phone numbers. Never add a real secret, token, or customer
payload here.

| Fixture | Produced by | Consumed by |
|---|---|---|
| `ticket/socket-ticket.json` | Node `signInboxSocketTicket` logic (`apps/backend/src/inbox/inbox-state.ts`) | `internal/token/fixture_test.go` — Node-signed admin/visitor tickets verify in Go; expired rejected |
| `emitter/frame.json` | Node `@socket.io/redis-emitter` frame via `notepack.io` | `internal/publish/fixture_test.go` — Go decodes Node frames and encodes a structurally identical frame; internal-note frame is admin-room only |
| `aes256gcm/token.json` | Node `EncryptionService` (`apps/backend/src/common/utils/encryption.ts`): `hex(iv16):hex(tag16):hex(ct)`, AES-256-GCM, no AAD | `internal/token/fixture_test.go` — reference decryptor (production decryptor lands with the Step 4 send path and must satisfy this fixture; note the 16-byte nonce) |
| `webhooks/*.json` + `webhooks/manifest.json` | Hand-shaped synthetic provider payloads (Meta/Instagram, WhatsApp, TikTok: text, duplicates, echo, attachment/media, postback, delivery/read, statuses, non-message event) | `internal/ingest/fixture_test.go` — parsers must match manifest expectations; `ingestOnce` payloads must store exactly one message across duplicate delivery |
| `courier/*.json` | Hand-shaped synthetic courier payloads (Steadfast delivered, Pathao/RedX paid, Carrybee delivered) | `internal/courier/courier_test.go` — meta extraction (consignment/invoice/notification type) must match |

The corpus pins **current** behaviour, including known drops
(postbacks, read watermarks, WhatsApp media captions are not turned
into message bodies today). When a later round changes that, update
the manifest expectation in the same change — that diff is the
record of the deliberate behaviour change. The TikTok no-text
payload's shape beyond the fields the parser reads is unverified
against real TikTok payloads.

Ticket `exp` is deliberately far-future (2100) so the fixture does
not rot; the signing secret is the published synthetic one, so the
token is not a credential anywhere.

## Regenerating

```sh
# from repo root; needs root node_modules (notepack.io)
node apps/inbox-intake/testdata/generate-fixtures.js
```

Output is deterministic. If regeneration produces a diff, a
Node-side contract changed — update the Go side and tests in the
same change; do not just commit the new bytes.
