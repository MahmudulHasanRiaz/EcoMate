/**
 * drizzle-kit config PREP (Packet 40 batch C) — Boss-gated.
 *
 * Adoption is per-DB Boss-approved (DRIFT-GATE-AB.md / design §7).
 * Prisma removal deleted the Prisma DDL path; until drizzle-kit
 * adoption is approved, no tool in this image applies auth DDL
 * (historical SQL retained in prisma/migrations/).
 * This file alone enables nothing:
 *  - no drizzle-kit dependency is installed (DEC-23 pin 0.31.11 owed),
 *  - no committed drizzle/ migration folder or journal exists,
 *  - no CI/staging/main job references it (dispatch-only prep only),
 *  - it carries NO dbCredentials, so push/migrate cannot connect to
 *    any live DB through it; `generate` needs no credentials.
 * Loading it throws unless the operator explicitly sets
 * ECOMATE_DRIZZLE_KIT_ADOPTION=auth-service for a Boss-approved adoption /
 * scratch generate-diff run for THIS app only. Plain .mjs with no
 * imports so app builds/typechecks never resolve drizzle-kit.
 */
if (process.env.ECOMATE_DRIZZLE_KIT_ADOPTION !== 'auth-service') {
  throw new Error(
    'drizzle-kit adoption is Boss-gated per DB and OFF for auth-service: ' +
      'set ECOMATE_DRIZZLE_KIT_ADOPTION=auth-service only for a Boss-approved ' +
      'scratch generate-diff / adoption run (Packet 40C prep).',
  );
}

export default {
  dialect: 'postgresql',
  schema: './src/database/schema.ts',
  out: './drizzle',
  verbose: true,
  strict: true,
};
