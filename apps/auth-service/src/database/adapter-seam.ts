// Better Auth adapter wiring seam — packet 27 batch C prep, WIRED
// packet 32 batch C: src/auth.ts buildInstance selects through
// selectAuthDatabaseAdapter with a per-process flag snapshot.
// Default OFF = Prisma adapter, zero functional change; no flag has
// been turned ON anywhere (staging proof owed first, DEC-4/DEC-18).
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
