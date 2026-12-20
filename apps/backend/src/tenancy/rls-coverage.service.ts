import { Inject, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';

interface CoverageRow {
  table_name: string;
  tenant_scoped: boolean;
  rls_enabled: boolean;
  rls_forced: boolean;
  has_policy: boolean;
  has_trigger: boolean;
}

interface RoleRow {
  rolname: string;
  rolsuper: boolean;
  rolbypassrls: boolean;
}

/**
 * Boot-time fail-closed gate for the tenant isolation boundary.
 *
 * The `rls_coverage` view is created by migration 0002. A tenant-scoped table
 * without FORCE RLS, the tenant_isolation policy, or the tenant_id_guard
 * trigger means a query could cross tenants — refuse to start.
 *
 * STEP2: both queries run on the shared Drizzle pool via
 * withSystemLookup('rls-coverage') instead of a per-tenant Prisma
 * client. Safe without a tenant GUC: pg_roles and the view are
 * catalog-only (pg_class / information_schema.columns / pg_policies
 * / pg_trigger), and the pool role is the same ecomate_app the
 * tenant Prisma pools used, so column visibility is unchanged.
 * Fail-closed is preserved: a disabled/unconfigured pool or a
 * failed query throws out of onModuleInit and boot refuses.
 * (TenancyModule already imports DatabaseModule.)
 */
@Injectable()
export class RlsCoverageService implements OnModuleInit {
  private readonly logger = new Logger(RlsCoverageService.name);

  constructor(
    @Inject(DATABASE_SERVICE) private readonly database: DatabaseService,
  ) {}

  async onModuleInit(): Promise<void> {
    const { roleRows, rows } = await this.database.withSystemLookup(
      'rls-coverage',
      async (tx) => ({
        roleRows: await tx.query<RoleRow & Record<string, unknown>>(
          `SELECT rolname, rolsuper, rolbypassrls
             FROM pg_roles
            WHERE rolname = current_user`,
        ),
        rows: await tx.query<CoverageRow & Record<string, unknown>>(
          `SELECT table_name, tenant_scoped, rls_enabled, rls_forced,
                  has_policy, has_trigger
             FROM rls_coverage
            ORDER BY table_name`,
        ),
      }),
    );

    // A superuser or BYPASSRLS role bypasses RLS entirely — FORCE RLS,
    // policies, and triggers are all moot. Assert the connected role
    // cannot bypass before trusting any of the coverage flags below.
    // Fail closed in production; warn-only in test/dev (the test role
    // ecomate_tenant_app is non-superuser without BYPASSRLS and passes).
    const role = roleRows[0];
    if (role && (role.rolsuper || role.rolbypassrls)) {
      const detail =
        `connected DB role "${role.rolname}" ` +
        (role.rolsuper
          ? 'is a superuser'
          : 'has BYPASSRLS') +
        ' — RLS is bypassed entirely for this role, so tenant isolation is not enforced by the database';
      if (process.env.NODE_ENV === 'production') {
        throw new Error(`DB role bypass check failed: ${detail}`);
      }
      this.logger.warn(
        `DB role bypass check: ${detail} (warn-only outside production)`,
      );
    }

    if (rows.length === 0) {
      throw new Error(
        'RLS coverage check failed: rls_coverage is empty (is migration 0002 applied?)',
      );
    }

    const tenantTables = rows.filter((row) => row.tenant_scoped);
    const gaps = tenantTables.filter(
      (row) =>
        !row.rls_enabled ||
        !row.rls_forced ||
        !row.has_policy ||
        !row.has_trigger,
    );

    if (gaps.length > 0) {
      const details = gaps
        .map(
          (row) =>
            `${row.table_name} (rls=${row.rls_enabled}, forced=${row.rls_forced}, ` +
            `policy=${row.has_policy}, trigger=${row.has_trigger})`,
        )
        .join(', ');
      throw new Error(
        `RLS coverage check failed for ${gaps.length}/${tenantTables.length} tenant table(s): ${details}`,
      );
    }

    this.logger.log(
      `RLS coverage verified: ${tenantTables.length} tenant table(s), ` +
        `${rows.length - tenantTables.length} global table(s)`,
    );
  }
}
