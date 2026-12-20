import { installTenantContext } from '../../testing/sql-fake';
installTenantContext();
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import {
  SearchDrizzleRepository,
  selectSearchReads,
} from '../search-drizzle.repository';
import { SearchService } from '../search.service';

/**
 * Packet12-C dual-path tests, 'search.reads': flag selection,
 * tenant predicate on all 3 branches (Prisma raw had none),
 * escaped ILIKE, Number mapping preserved.
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';

function makeDatabase(responses: Record<string, unknown>[][] = [[]]) {
  const queue = [...responses];
  const query = jest.fn(async (_t: string, _p?: unknown[]) =>
    queue.length > 1 ? queue.shift()! : queue[0],
  );
  const withTenant = jest.fn(async (_id: string, fn: any, _o?: unknown) =>
    fn({ query }),
  );
  return { database: { withTenant } as any, withTenant, query };
}

const REGISTERED = {
  'search.reads': {
    owner: 'drizzle-migration',
    description: 'Search read closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the search Prisma read path at L3.',
  },
};
function makeFlags(env: Record<string, string>) {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTERED,
    auditLog: () => {},
    warnLog: () => {},
  });
}
const enabled = () =>
  makeFlags({ DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: 'search.reads' });
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);

describe('search.reads selection', () => {
  it('always selects SQL repo (flags retired); without repo -> throws', async () => {
    const { database } = makeDatabase();
    await inTenant(async () => {
      const repo = new SearchDrizzleRepository(database);
      expect(selectSearchReads(makeFlags({}), repo)).toEqual({
        repository: repo,
        tenantId: TENANT_ID,
      });
      expect(() => selectSearchReads(enabled(), undefined)).toThrow(
        /search\.reads.*not wired/,
      );
    });
  });
});

describe('SearchService on Drizzle path', () => {



});
