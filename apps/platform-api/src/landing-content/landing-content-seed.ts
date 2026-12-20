/**
 * Landing-content seeding (create-if-not-exists ONLY).
 *
 * The ported reference content (prisma/seed/landing-content.json,
 * generated from apps/landing/data/landingContent.ts) is the DEFAULT.
 * Admin edits in the console must never be clobbered by a re-seed, so
 * this upsert creates a row only when its (section, key, locale) triple
 * is absent — an existing row is left untouched, whatever its value.
 *
 * Dependency-free (no Nest imports) so prisma/seed.ts can import it
 * under tsx without booting the app.
 *
 * Dual-path (platform P11-C, existing landing.writes closure):
 * seedLandingContentSql is the pure-SQL form on a caller-supplied
 * query executor (the seed script's own pg Pool — no new pool, no
 * Nest facade in a seed process). prisma/seed.ts selects it only
 * when the landing.writes flag env resolves ON (master gate +
 * override/list, ClosureFlagsService semantics); default OFF =
 * Prisma form below, byte-identical. ON CONFLICT DO NOTHING on
 * the (section, key, locale) unique makes create-if-not-exists
 * atomic per row (Prisma: find-then-create, race = P2002 abort);
 * counts and the published/version-1 shape are identical.
 */

export interface LandingContentSeedRow {
  section: string;
  key: string;
  locale: string;
  value: unknown;
  sortOrder?: number;
  isActive?: boolean;
}

export interface LandingContentSeedClient {
  landingContent: {
    findUnique(args: {
      where: {
        section_key_locale: {
          section: string;
          key: string;
          locale: string;
        };
      };
    }): Promise<unknown>;
    create(args: { data: Record<string, unknown> }): Promise<unknown>;
  };
}

export async function seedLandingContent(
  prisma: LandingContentSeedClient,
  rows: LandingContentSeedRow[],
): Promise<{ created: number; skipped: number }> {
  let created = 0;
  let skipped = 0;
  for (const row of rows) {
    const existing = await prisma.landingContent.findUnique({
      where: {
        section_key_locale: {
          section: row.section,
          key: row.key,
          locale: row.locale,
        },
      },
    });
    if (existing) {
      skipped += 1;
      continue;
    }
    // Seeded rows are PUBLISHED (the seed bypasses the API, whose
    // POST creates drafts — seed rows must be visible on the landing
    // from the first boot, as they were before draft/publish existed).
    await prisma.landingContent.create({
      data: {
        section: row.section,
        key: row.key,
        locale: row.locale,
        value: row.value,
        sortOrder: row.sortOrder ?? 0,
        isActive: row.isActive ?? true,
        status: 'published',
        version: 1,
      },
    });
    created += 1;
  }
  return { created, skipped };
}

/** Minimal query executor: pg Pool/Client or a PlatformTx. */
export interface LandingContentSeedSqlExecutor {
  query(
    text: string,
    params?: unknown[],
  ): Promise<{ rows: unknown[] } | unknown[]>;
}

/**
 * SQL form of seedLandingContent: one parameterized
 * INSERT ... ON CONFLICT (section, key, locale) DO NOTHING
 * RETURNING id per row; a returned row = created, none = skipped
 * (existing/admin-edited row untouched). id/createdAt/updatedAt
 * are explicit (Prisma @default(uuid())/@updatedAt are
 * client-side): gen_random_uuid() + UTC wall time, the same
 * values the Prisma create wrote.
 */
export async function seedLandingContentSql(
  executor: LandingContentSeedSqlExecutor,
  rows: LandingContentSeedRow[],
): Promise<{ created: number; skipped: number }> {
  let created = 0;
  let skipped = 0;
  for (const row of rows) {
    const result = await executor.query(
      'INSERT INTO "LandingContent" ' +
        '(id, section, key, locale, value, "sortOrder", "isActive", ' +
        'status, version, "createdAt", "updatedAt") ' +
        "VALUES (gen_random_uuid()::text, $1, $2, $3, $4::jsonb, $5, $6, " +
        "'published', 1, (now() AT TIME ZONE 'UTC'), " +
        "(now() AT TIME ZONE 'UTC')) " +
        'ON CONFLICT (section, key, locale) DO NOTHING RETURNING id',
      [
        row.section,
        row.key,
        row.locale,
        JSON.stringify(row.value),
        row.sortOrder ?? 0,
        row.isActive ?? true,
      ],
    );
    const returned = Array.isArray(result) ? result : result.rows;
    if (returned.length > 0) created += 1;
    else skipped += 1;
  }
  return { created, skipped };
}

/**
 * landing.writes flag resolution for the seed process, mirroring
 * ClosureFlagsService exactly: master gate must be 'true'; a
 * per-closure override wins both ways; otherwise the closures
 * list decides. Anything else = OFF (fail-to-Prisma).
 */
export function landingSeedSqlEnabled(
  env: Record<string, string | undefined>,
): boolean {
  const bool = (raw: string | undefined): boolean | undefined => {
    if (raw === undefined) return undefined;
    const value = raw.trim().toLowerCase();
    if (value === 'true') return true;
    if (value === 'false') return false;
    return undefined;
  };
  if (bool(env.PLATFORM_DRIZZLE_DATABASE_ENABLED) !== true) return false;
  const override = bool(env.PLATFORM_DRIZZLE_CLOSURE_LANDING_WRITES);
  if (override !== undefined) return override;
  return (env.PLATFORM_DRIZZLE_CLOSURES ?? '')
    .split(',')
    .map((item) => item.trim())
    .includes('landing.writes');
}
