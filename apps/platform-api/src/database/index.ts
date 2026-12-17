/**
 * Public surface of the platform database package. Intentionally
 * exports only the withPlatform facade, its module/token, context
 * minters, types, errors and closure flags. The pg Pool and Drizzle
 * `db` instance are NOT exported and must never be added here
 * (bare-db ban; locked by database.service.spec.ts export-surface
 * test).
 */
export { PlatformDatabaseService } from './database.service';
export type {
  PgClientLike,
  PgPoolLike,
  PlatformDatabaseServiceOptions,
} from './database.service';
export {
  InjectPlatformDatabase,
  PLATFORM_DATABASE_SERVICE,
  PlatformDatabaseModule,
} from './database.module';
export {
  mintOperatorContext,
  mintPublicCaptureContext,
  mintSystemContext,
} from './context';
export type {
  MintOperatorContextInput,
  MintPublicCaptureContextInput,
  MintSystemContextInput,
} from './context';
export {
  CLOSURE_FLAGS,
  CLOSURE_REGISTRY,
  ClosureFlagsModule,
  ClosureFlagsService,
  InjectClosureFlags,
  InjectPlatformClosureFlags,
  PLATFORM_CLOSURE_FLAGS,
  PLATFORM_CLOSURE_REGISTRY,
  UnknownClosureError,
} from './flags';
export type {
  ClosureDefinition,
  ClosureFlagState,
  ClosureKey,
  PlatformClosureKey,
} from './flags';
export { parseDatabaseConfig } from './database.config';
export type { DatabaseConfig } from './database.config';
export * from './database.errors';
export {
  PLATFORM_PUBLIC_CAPTURE_PURPOSES,
  PLATFORM_PURPOSES,
  PLATFORM_PURPOSE_DEFAULT_OPERATION_CLASS,
  PLATFORM_PURPOSE_ROLES,
  PLATFORM_PURPOSE_SYSTEM_JOBS,
  PLATFORM_AUDIT_ACTOR_OVERRIDE_PURPOSES,
  PLATFORM_AUDIT_NULL_PURPOSES,
  PLATFORM_SECRET_PURPOSES,
  PLATFORM_READ_ROLES,
  PLATFORM_ROLES,
} from './database.types';
export type {
  OperationClass,
  PlatformAuditDescriptor,
  PlatformContext,
  PlatformIdentity,
  PlatformPublicCapturePurpose,
  PlatformPublicCaptureSource,
  PlatformPurpose,
  PlatformRole,
  PlatformTx,
  WithPlatformOptions,
} from './database.types';
