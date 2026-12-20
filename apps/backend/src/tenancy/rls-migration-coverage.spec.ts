import * as fs from 'fs';
import * as path from 'path';
import { allModels } from '../testing/model-metadata';

/**
 * Static RLS migration coverage guard (slice B).
 *
 * The boot-time RlsCoverageService only sees tables that already exist in
 * a live database. A tenant table added to the model metadata without a
 * migration that enables FORCE RLS + the tenant_isolation policy +
 * tenant_id_guard trigger would sail through unit tests and only fail
 * at boot — or, on a database where the table was created by another
 * path, silently serve cross-tenant rows. This spec parses the schema
 * and every migration and asserts the coverage statically, so CI fails
 * the moment a tenant-scoped table lacks its RLS migration.
 *
 * It also pins the three genuinely global tables (no tenantId column):
 * anything else uncovered is a gap, not a design choice.
 */

const KNOWN_GLOBAL_TABLES = new Set([
  'MarketingPlatform',
  // PaymentOption was global until 2026-12-11; it is tenant-scoped
  // now (20261211120000_payment_option_tenant_scope) and must stay
  // RLS-covered like every other tenant table.
  'SourcePlatform',
]);

interface SchemaModel {
  model: string;
  table: string;
  hasTenantId: boolean;
}

export function parseSchemaModels(schemaText: string): SchemaModel[] {
  const models: SchemaModel[] = [];
  for (const [, name, body] of schemaText.matchAll(
    /model (\w+) \{(.*?)\n\}/gs,
  )) {
    const map = body.match(/@@map\("([^"]+)"\)/);
    models.push({
      model: name,
      table: map?.[1] ?? name,
      hasTenantId: /^\s*tenantId\s/m.test(body),
    });
  }
  return models;
}

export function parseCoveredTables(migrationSqls: string[]): Set<string> {
  const covered = new Set<string>();
  for (const sql of migrationSqls) {
    for (const [, table] of sql.matchAll(
      /ALTER TABLE "([^"]+)" ENABLE ROW LEVEL SECURITY/g,
    )) {
      covered.add(table);
    }
    // Dynamic RLS loops: FOREACH t IN ARRAY ARRAY['A','B',...] — the loop
    // enables RLS + policy + trigger + grant for every listed table.
    for (const [, list] of sql.matchAll(
      /FOREACH t IN ARRAY ARRAY\[(.*?)\] LOOP/gs,
    )) {
      for (const [, table] of list.matchAll(/'([^']+)'/g)) {
        covered.add(table);
      }
    }
  }
  return covered;
}

export function findUncoveredModels(
  schemaText: string,
  migrationSqls: string[],
): SchemaModel[] {
  const models = parseSchemaModels(schemaText);
  const covered = parseCoveredTables(migrationSqls);
  return models.filter((m) => m.hasTenantId && !covered.has(m.table));
}

describe('parse helpers (synthetic negative tests)', () => {
  const schema = `
model Covered {
  tenantId String @map("tenant_id") @db.Uuid
  id       String @id
  @@map("Covered")
}
model Missing {
  tenantId String @map("tenant_id") @db.Uuid
  id       String @id
  @@map("MissingTable")
}
model Global {
  id   String @id
  name String
}
`;

  it('reports a tenant table with no RLS migration as uncovered', () => {
    const uncovered = findUncoveredModels(schema, [
      'ALTER TABLE "Covered" ENABLE ROW LEVEL SECURITY;',
    ]);
    expect(uncovered.map((m) => m.table)).toEqual(['MissingTable']);
  });

  it('counts a FOREACH loop listing as coverage', () => {
    const uncovered = findUncoveredModels(schema, [
      `DO $$ DECLARE t TEXT; BEGIN FOREACH t IN ARRAY ARRAY['Covered','MissingTable'] LOOP
         EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
       END LOOP; END $$;`,
    ]);
    expect(uncovered).toEqual([]);
  });

  it('never flags a table without a tenantId column', () => {
    const uncovered = findUncoveredModels(schema, []);
    expect(uncovered.map((m) => m.model)).not.toContain('Global');
  });
});

describe('RLS migration coverage (live repo files)', () => {
  const backendDir = path.join(__dirname, '..', '..');
  // Chunk G: schema.prisma is deleted; models come from lane-D metadata,
  // rendered back into the synthetic schema-text shape the parsers above
  // (and their negative tests) already understand.
  const schemaText = allModels()
    .map((m) => {
      const tenant = m.fields.some((f) => f.name === 'tenantId')
        ? '  tenantId String @map("tenant_id") @db.Uuid\n'
        : '';
      return `model ${m.name} {\n${tenant}  id String @id\n  @@map("${m.table}")\n}`;
    })
    .join('\n');
  const migrationsDir = path.join(backendDir, 'prisma', 'migrations');
  const migrationSqls = fs
    .readdirSync(migrationsDir)
    .filter((name) => fs.existsSync(path.join(migrationsDir, name, 'migration.sql')))
    .map((name) =>
      fs.readFileSync(path.join(migrationsDir, name, 'migration.sql'), 'utf8'),
    );

  it('parses the real model metadata and migrations', () => {
    expect(parseSchemaModels(schemaText).length).toBeGreaterThan(200);
    expect(migrationSqls.length).toBeGreaterThan(30);
  });

  it('covers every tenant-scoped table with an RLS migration', () => {
    const uncovered = findUncoveredModels(schemaText, migrationSqls);
    expect(uncovered).toEqual([]);
  });

  it('covers the Dec-1 metering tables (StorageDailyGauge, SwuDailyCounter)', () => {
    const covered = parseCoveredTables(migrationSqls);
    expect(covered.has('StorageDailyGauge')).toBe(true);
    expect(covered.has('SwuDailyCounter')).toBe(true);
  });

  it('leaves only the known global tables uncovered, and they carry no tenant data', () => {
    const models = parseSchemaModels(schemaText);
    const covered = parseCoveredTables(migrationSqls);
    const uncovered = models.filter((m) => !covered.has(m.table));
    expect(new Set(uncovered.map((m) => m.table))).toEqual(
      KNOWN_GLOBAL_TABLES,
    );
    for (const model of uncovered) {
      expect(model.hasTenantId).toBe(false);
    }
  });
});
