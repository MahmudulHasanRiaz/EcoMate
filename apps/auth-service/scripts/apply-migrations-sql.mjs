// Apply retained auth DDL history (prisma/migrations/*/migration.sql)
// to a FRESH database — CI test provisioning only. Runtime startup
// runs no migrate step (schema already applied in staging/production;
// future DDL ownership is coordinator-owned). Idempotent: if the
// "user" table already exists, nothing is applied.
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const url = process.env.AUTH_DB_URL;
if (!url) {
  console.error('AUTH_DB_URL is required');
  process.exit(1);
}
const migrationsDir = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  'prisma',
  'migrations',
);
const dirs = readdirSync(migrationsDir)
  .filter((d) => /^\d/.test(d))
  .sort();

const client = new pg.Client({ connectionString: url });
await client.connect();
try {
  const { rows } = await client.query(
    `SELECT to_regclass('"user"') AS reg`,
  );
  if (rows[0].reg) {
    console.log('auth schema already present; skipping DDL apply');
  } else {
    for (const dir of dirs) {
      const sql = readFileSync(join(migrationsDir, dir, 'migration.sql'), 'utf8');
      await client.query(sql);
      console.log(`applied ${dir}`);
    }
  }
} finally {
  await client.end();
}
