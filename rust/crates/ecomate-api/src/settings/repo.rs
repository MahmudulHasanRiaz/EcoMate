//! SQL port spec (legs pending, SETTINGS-COVERAGE.md):
//! SystemSetting key/value rows tenant-predicated + RLS GUC;
//! secret presence via `<key>_set`, values never selected for
//! secret keys on read paths. UserSettings own-scoped upserts.
//! SmtpConfig one row/tenant, passwordEncrypted only.
//! AuthSettings provider rows, clientId/Secret AES-256-GCM
//! `ivHex:tagHex:cipherHex`. LandingPage/CmsPage slug unique
//! per tenant (409 on conflict). FeedConfig token hashed at
//! rest — verify vs Node repo at SQL leg. All parameterized,
//! tenant_id predicate + with_tenant tx.
