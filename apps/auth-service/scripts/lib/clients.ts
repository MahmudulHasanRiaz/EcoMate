/**
 * Delegate-to-SQL clients for the three databases the Phase 2 scripts touch.
 *
 * Prisma-removal chunk F: was three PrismaClients (@prisma/client tenant,
 * platform-api generated, auth-service generated) over pg Pools with the
 * PrismaPg adapter. Now each is a pg-delegate client (see
 * pg-delegate-client.ts) over the same Pool, with metadata generated from
 * the same schemas (pg-delegate-metadata.ts):
 *  - tenant:   apps/backend/prisma/schema.prisma
 *  - platform: apps/platform-api/prisma/schema.prisma
 *  - auth:     apps/migration-runner/auth-prisma/schema.prisma
 *              (target, ecomate_auth)
 *
 * Known pre-existing breakage, preserved not papered over: scripts 01/03
 * read `tenant.betterAuthUser` / `tenant.betterAuthAccount`, but those
 * models no longer exist in the backend schema (removed after the
 * central-auth migration), so a freshly generated PrismaClient had no
 * such delegates either. The pg-delegate client throws a clear
 * unknown-delegate error at that call. Whether 01-05b + migration-runner
 * should now be archived instead of converted is a coordinator/Boss
 * decision (chunk C report §4); this conversion keeps them runnable for
 * the delegates that still exist.
 */
import { Pool } from 'pg';
import {
  createPgDelegateClient,
  type PgDelegateClient,
} from './pg-delegate-client.js';
import {
  AUTH_PG_DELEGATE_METADATA,
  PLATFORM_PG_DELEGATE_METADATA,
  TENANT_PG_DELEGATE_METADATA,
} from './pg-delegate-metadata.js';
import type { MigrationEnv } from './migration-common.js';

export type TenantPrismaClient = PgDelegateClient;
export type PlatformPrismaClient = PgDelegateClient;
export type AuthPrismaClient = PgDelegateClient;

export interface MigrationClients {
  tenant: TenantPrismaClient;
  platform: PlatformPrismaClient;
  auth: AuthPrismaClient;
  close: () => Promise<void>;
}

function makePool(connectionString: string): Pool {
  return new Pool({ connectionString, max: 5 });
}

export function makeClients(env: MigrationEnv): MigrationClients {
  const tenantPool = makePool(env.tenantDbUrl);
  const platformPool = makePool(env.platformDbUrl);
  const authPool = makePool(env.authDbUrl);
  const tenant = createPgDelegateClient(
    tenantPool,
    TENANT_PG_DELEGATE_METADATA,
  );
  const platform = createPgDelegateClient(
    platformPool,
    PLATFORM_PG_DELEGATE_METADATA,
  );
  const auth = createPgDelegateClient(authPool, AUTH_PG_DELEGATE_METADATA);
  return {
    tenant,
    platform,
    auth,
    close: async () => {
      await tenant.$disconnect().catch(() => undefined);
      await platform.$disconnect().catch(() => undefined);
      await auth.$disconnect().catch(() => undefined);
      await tenantPool.end().catch(() => undefined);
      await platformPool.end().catch(() => undefined);
      await authPool.end().catch(() => undefined);
    },
  };
}
