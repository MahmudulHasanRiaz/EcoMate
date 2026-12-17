// Better Auth adapter wiring seam — packet 27 batch C, flag-OFF prep,
// UNWIRED. src/auth.ts buildInstance still hardcodes
// prismaAdapter(prisma, { provider: 'postgresql' }); the auth-tier
// wiring change replaces that one line with selectAuthDatabaseAdapter
// and is deliberately not done here (no live auth change in prep).
//
// Selection semantics:
//  - Flag OFF / garbled / master OFF -> Prisma adapter (fail-to-Prisma,
//    byte-identical to today; AuthDrizzleDb is never touched, so the
//    Drizzle pool stays uncreated with 0 connections).
//  - Flag ON + AuthDrizzleDb -> Drizzle adapter on the scoped pool,
//    parity defaults (transaction off, joins off — see auth-db.ts).
//  - Flag ON but no AuthDrizzleDb -> throw. An explicit opt-in with
//    missing wiring must fail closed at boot, not silently run Prisma
//    while operators believe the flip happened.
// Rollback at wiring time = flag off + restart; same tables/rows/ids,
// sessions survive (proof owed on staging before production flip).
import { prismaAdapter } from 'better-auth/adapters/prisma';
import type { AuthDrizzleDb } from './auth-db.js';
import { useDrizzleAuthAdapter } from './flags.js';

export function selectAuthDatabaseAdapter(deps: {
  // PrismaClient (structural: prismaAdapter accepts the client as-is).
  prisma: Parameters<typeof prismaAdapter>[0];
  authDb: AuthDrizzleDb | null;
  env?: Record<string, string | undefined>;
}) {
  if (!useDrizzleAuthAdapter(deps.env ?? process.env)) {
    return prismaAdapter(deps.prisma, { provider: 'postgresql' });
  }
  if (!deps.authDb) {
    throw new Error(
      'auth.adapter flag is ON but no AuthDrizzleDb was supplied; ' +
        'refusing silent Prisma fallback',
    );
  }
  return deps.authDb.createBetterAuthAdapter();
}
