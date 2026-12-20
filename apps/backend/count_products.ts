import { Pool } from 'pg';

// Prisma removal (chunk C): pg-only. The previous bare
// `new PrismaClient()` threw under Prisma 7 (driver adapter required),
// so this script was already broken; table/column names are the
// unmapped Prisma model names ("Product", "ProductVariant", "isActive").
const pool = new Pool({ connectionString: process.env.DATABASE_URL });

async function count(sql: string): Promise<number> {
  const { rows } = await pool.query<{ count: string }>(sql);
  return Number(rows[0].count);
}

async function main() {
  const productCount = await count('SELECT count(*) AS count FROM "Product"');
  const activeCount = await count(
    'SELECT count(*) AS count FROM "Product" WHERE "isActive" = true',
  );
  const variantCount = await count(
    'SELECT count(*) AS count FROM "ProductVariant"',
  );

  console.log(`Total Products: ${productCount}`);
  console.log(`Active Products: ${activeCount}`);
  console.log(`Total Variants: ${variantCount}`);
}

main()
  .catch(console.error)
  .finally(() => pool.end());
