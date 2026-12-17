// Auth Drizzle prep surface (packet 27 batch C, flag OFF, unwired).
// The bare Drizzle db / pg Pool are never exported — only the scoped
// facade, the adapter seam, flags, schema tables and closures.
export * from './flags.js';
export * from './schema.js';
export {
  AuthDrizzleDb,
  AuthDrizzleDisabledError,
  AuthDrizzleNotConfiguredError,
  RawNowWriteBannedError,
  parseAuthTimestampUtc,
  type AuthDrizzleDbOptions,
} from './auth-db.js';
export { selectAuthDatabaseAdapter } from './adapter-seam.js';
export * from './service-tables.js';
