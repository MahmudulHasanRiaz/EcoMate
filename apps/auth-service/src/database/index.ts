// Auth Drizzle surface. The bare Drizzle db / pg Pool are never
// exported — only the scoped facade, schema tables and ops.
export * from './schema.js';
export {
  AuthDrizzleDb,
  AuthDrizzleNotConfiguredError,
  RawNowWriteBannedError,
  parseAuthTimestampUtc,
  type AuthDrizzleDbOptions,
} from './auth-db.js';
export * from './service-tables.js';
export * from './direct-reads.js';
