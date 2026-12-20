/**
 * Public surface of the database package. Intentionally exports only
 * the context-mode facade, its module/token, types, and errors.
 * The pg Pool and Drizzle `db` instance are NOT exported and must
 * never be added here (PLAN-v3 §3.4 bare-db ban; locked by
 * database.service.spec.ts export-surface test).
 */
export { DatabaseService } from './database.service';
export type {
  DatabasePoolStats,
  DatabaseServiceOptions,
  PgClientLike,
  PgPoolLike,
} from './database.service';
export {
  DATABASE_SERVICE,
  DatabaseModule,
  InjectDatabase,
} from './database.module';
export {
  CLOSURE_FLAGS,
  CLOSURE_REGISTRY,
  ClosureFlagsModule,
  ClosureFlagsService,
  InjectClosureFlags,
  UnknownClosureError,
} from './flags';
export type {
  ClosureDefinition,
  ClosureFlagState,
  ClosureKey,
} from './flags';
export { parseDatabaseConfig } from './database.config';
export type { DatabaseConfig } from './database.config';
export * from './database.errors';
export {
  IMPERSONATION_MAX_MS,
  SYSTEM_LOOKUP_PURPOSES,
} from './database.types';
export type {
  AccessMode,
  ImpersonationMeta,
  IsolationLevel,
  LookupTx,
  OperationClass,
  PlatformAuditEvent,
  PlatformAuditMeta,
  PlatformAuditSink,
  PlatformTx,
  SystemLookupPurpose,
  TenantTx,
  TenantTxOptions,
  TxFacade,
} from './database.types';
