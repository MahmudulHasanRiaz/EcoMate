import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
  Inject,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service';
import { normalizePhone, phoneVariants } from '../common/utils/phone-utils';
import { CentralAuthClient } from '../auth/central-auth.client';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';
import { DATABASE_SERVICE } from '../database/database.module';
import type { DatabaseService } from '../database/database.service';
import {
  CLOSURE_FLAGS,
  type ClosureFlagsService,
  type ClosureKey,
} from '../database/flags';
import { SHADOW_COMPARE, type ShadowCompareService } from '../database/shadow';
import {
  CustomersDrizzleRepository,
  type CustomerSearchPlan,
} from './customers-drizzle.repository';
import {
  CustomersOrderMoneySummaryDrizzleRepository,
  selectCustomersOrderMoneySummary,
} from './customers-order-money-summary-drizzle.repository';
import {
  CustomersPinnedDrizzleRepository,
  customersPinned,
} from './customers-pinned-drizzle.repository';

@Injectable()
export class CustomersService {
  private readonly drizzleReads?: CustomersDrizzleRepository;
  private readonly drizzleMoneySummary?: CustomersOrderMoneySummaryDrizzleRepository;

  /**
   * DatabaseService and ClosureFlagsService are optional (appended
   * after the existing params) so existing tests and any boot
   * without those modules keep working on the Prisma path
   * (fail-to-Prisma). CustomersModule imports both; construction
   * never connects (lazy pool), so flag-off boot is unchanged.
   */
  constructor(
    private readonly prisma: PrismaService,
    @Inject(ConfigService) private config: ConfigService,
    // Central auth client (global module). @Optional so unit tests that
    // construct the service by hand keep working.
    @Optional()
    private readonly centralAuth?: CentralAuthClient,
    @Optional() @Inject(DATABASE_SERVICE) database?: DatabaseService,
    @Optional()
    @Inject(CLOSURE_FLAGS)
    private flags?: ClosureFlagsService,
    @Optional()
    @Inject(SHADOW_COMPARE)
    private shadow?: ShadowCompareService,
  ) {
    this.drizzleReads = database
      ? new CustomersDrizzleRepository(database)
      : undefined;
    this.drizzleMoneySummary = database
      ? new CustomersOrderMoneySummaryDrizzleRepository(database)
      : undefined;
    this.pinnedRepo = database
      ? new CustomersPinnedDrizzleRepository(database)
      : undefined;
  }

  private readonly pinnedRepo?: CustomersPinnedDrizzleRepository;

  private pinned() {
    return customersPinned(this.pinnedRepo);
  }

  /**
   * Packet49-B 'customers.order-money-summary' (flag OFF):
   * findOne/getOrderSummary aggregate + recent-orders money
   * legs only; everything else keeps its existing closure.
   * Money is never shadowed/dual-executed.
   */
  private drizzleMoney() {
    return selectCustomersOrderMoneySummary(
      this.drizzleMoneySummary,
      this.flags,
    );
  }

  /**
   * Dual-path read selection (packet8 batch A, hr-leave pattern):
   * the closure-flag system is the only enable path —
   * 'customers.reads' via DRIZZLE_CLOSURES /
   * DRIZZLE_CLOSURE_CUSTOMERS_READS (+ optional tenant cohort),
   * gated by the DRIZZLE_DATABASE_ENABLED master switch. Anything
   * else — flags unwired, default off, master off, cohort
   * mismatch — is the Prisma path. Rollback is flipping the
   * closure flag off.
   *
   * Scope is the lowest-risk profile reads ONLY: findAll in full
   * and findOne's initial profile header. findOne's money
   * aggregate/stats/recent orders, getOrderSummary, all writes
   * (block/unblock, findOrCreateCustomer, linkPhones) and their
   * internal checks stay on Prisma even with the closure enabled.
   * See customers-drizzle.repository.ts header.
   *
   * The cohort check uses the tenant from request context when one
   * is present (cohort configured + no tenant = off, per
   * closure-flag semantics); requireTenantId() runs only once
   * Drizzle is selected, for the query itself, so the Prisma path
   * never gains a tenant-context requirement it did not have.
   * Enabled but no DatabaseService wired is a misconfiguration and
   * throws — silently serving Prisma would mask it, and a Drizzle
   * error likewise surfaces instead of falling back.
   *
   * The 'customers.reads' registry entry + env companions land in
   * the packet8 integration packet (not touched here; the cast
   * below goes away then); defaults off (fail-to-Prisma) until
   * then.
   */
  private drizzleRead(): {
    repository: CustomersDrizzleRepository;
    tenantId: string;
  } {
    const tenantId = getTenantContext()?.tenantId;
    
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "customers.reads" is enabled but DatabaseService ' +
          'is not wired into CustomersModule; refusing to silently ' +
          'fall back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  /**
   * What a findAll search string means, computed once for both
   * paths so they can never disagree: exact phone (all stored
   * forms) or partial phone fragment, never both.
   */
  /**
   * Dual-path write selection (packet18c, categories pattern):
   * 'customers.writes' via DRIZZLE_CLOSURES /
   * DRIZZLE_CLOSURE_CUSTOMERS_WRITES (+ optional _TENANTS cohort),
   * gated by DRIZZLE_DATABASE_ENABLED. Default off = Prisma;
   * rollback is flipping the flag off. Registry entry + env
   * companions land in the packet18 integration packet (not
   * touched here; the ClosureKey cast goes away then) — until
   * registered, production warns + fails to Prisma and dev/test
   * throw on the unknown key. Flags-unwired short-circuits first.
   * Scope: block/unblock + linkPhones without a caller tx.
   * findOrCreateCustomer (identity/exactly-once + central check)
   * and money aggregates stay PINNED on Prisma.
   */
  private drizzleWrite(): {
    repository: CustomersDrizzleRepository;
    tenantId: string;
  } {
    
    const tenantId = getTenantContext()?.tenantId;
    
    if (!this.drizzleReads) {
      throw new Error(
        'Closure "customers.writes" is enabled but DatabaseService ' +
          'is not wired into CustomersModule; refusing to silently ' +
          'fall back to Prisma',
      );
    }
    return { repository: this.drizzleReads, tenantId: requireTenantId() };
  }

  private customerSearchPlan(search: string): CustomerSearchPlan {
    const normalizedPhone = normalizePhone(search);
    if (normalizedPhone) {
      // Legacy rows store the number as +880…, 880… or 01… — an exact
      // match on the normalised form alone silently misses them
      // (phoneVariants exists for exactly this). Same for link rows.
      return {
        search,
        variants: phoneVariants(normalizedPhone),
        partialDigits: null,
      };
    }
    // Partial phone search: a phone-shaped fragment (digits with
    // optional +/spaces/dashes, 4+ digits) must match the stored
    // number and linked numbers by substring. The digit fragment is
    // a substring of every stored form for the common cases
    // ('01712' ⊂ '+8801712…', '171234' ⊂ all three forms), so one
    // contains covers primary + legacy forms. Without this, typing
    // a partial number in the customers search returned nothing.
    const digits = search.replace(/[^\d]/g, '');
    const partialDigits =
      digits.length >= 4 && /^[\d+\-\s()]+$/.test(search.trim())
        ? digits
        : null;
    return { search, variants: null, partialDigits };
  }

  /**
   * True when the central user id holds an org membership in this
   * tenant — i.e. the profile is STAFF, not a customer. Customer
   * identity is membership exclusion now (the profile stores no role).
   * Fail-soft: on a central lookup failure the profile reads as a
   * customer (the guard already fails closed for staff requests, and
   * the customers surface is admin-only).
   */
  private async isOrgMember(
    centralId: string | null | undefined,
  ): Promise<boolean> {
    if (!centralId || !this.centralAuth) return false;
    try {
      const role = await this.centralAuth.getMemberRoleInternal(
        this.centralAuth.resolveTenantIdForOrg(),
        centralId,
      );
      return role !== null;
    } catch {
      return false;
    }
  }

  /** Org-member central ids (bulk, for list exclusion). Fail-soft: []. */
  private async orgMemberIds(): Promise<string[]> {
    if (!this.centralAuth) return [];
    try {
      const members = await this.centralAuth.listOrganizationMembersInternal(
        this.centralAuth.resolveTenantIdForOrg(),
      );
      return members.map((m) => m.userId);
    } catch {
      return [];
    }
  }

  private getEmailDomain(): string {
    const appUrl = this.config.get<string>('APP_URL') || '';
    try {
      const host = new URL(appUrl).hostname;
      return host || 'localhost';
    } catch {
      return appUrl.replace(/^https?:\/\//, '').split(':')[0] || 'localhost';
    }
  }

  /**
   * True when an address is the synthetic placeholder WE generated
   * (`cust_<phoneDigits>@<app domain>`) rather than something the customer
   * supplied. Only a synthetic address may be replaced by an incoming order;
   * a real address is customer-owned and stays put.
   *
   * The phone must match too, so a synthetic-looking address belonging to a
   * different customer is never rewritten.
   */
  private isSyntheticEmail(storedEmail: string | null, phone: string): boolean {
    if (!storedEmail) return true; // nothing real stored yet
    const phoneDigits = (phone || '').replace(/[^\d]/g, '');
    if (!phoneDigits) return false;
    const domain = this.getEmailDomain();
    return (
      storedEmail.toLowerCase() === `cust_${phoneDigits}@${domain}`.toLowerCase()
    );
  }

  async findAll(query: { search?: string; page?: number; perPage?: number }) {
    const page =
      Number.isFinite(query.page) && query.page! > 0 ? query.page! : 1;
    const perPage =
      Number.isFinite(query.perPage) && query.perPage! > 0
        ? Math.min(query.perPage!, 100)
        : 20;
    // Customer = profile minus org members. Staff profiles are excluded
    // by membership (the profile stores no role any more); profile rows
    // with no central id (guest checkouts) are customers by definition.
    const memberIds = await this.orgMemberIds();
    const plan = query.search ? this.customerSearchPlan(query.search) : null;
    const drizzle = this.drizzleRead();
    {
      return drizzle.repository.findAll(
        drizzle.tenantId,
        page,
        perPage,
        memberIds,
        plan,
      );
    }
  }

  async findOne(id: string) {
    // Only this header lookup flips with 'customers.reads'; the
    // org-member check and everything below (money aggregate,
    // orders, phones/IPs + block state, addresses, stats) stay on
    // Prisma on both paths. Null here (or org member below) is
    // the controller's 404, identically on both paths.
    const drizzle = this.drizzleRead();
    
    const repo = this.drizzleReads;
    const tenantId = getTenantContext()?.tenantId;
    const user = (await drizzle.repository.findOneProfile(drizzle.tenantId, id));
    if (!user) return null;
    if (await this.isOrgMember(user.betterAuthUserId)) return null;

    const money = this.drizzleMoney();
    const { aggregation, recentOrders } = (await money.repository.orderMoneySummary(
          money.tenantId,
          user.id,
          true,
        ));

    const lastOrder = recentOrders[0] || null;

    // ---- Linked phones (primary + secondaries), each with block state ----
    const linkedPhones = await this.getLinkedPhones(user.id);
    // LIVE block state only — the same predicate the order-creation
    // enforcement uses (BlockedEntriesService.findBlockedPhone). This query
    // previously matched ANY historical row, so an unblocked or expired
    // number showed "Blocked" forever and Unblock appeared to do nothing
    // (owner report 2026-10-31).
    const drizzleExtras = this.drizzleRead();
    const phoneBlockRows = linkedPhones.length
      ? (await drizzleExtras.repository.blockedPhones(
            drizzleExtras.tenantId,
            linkedPhones.map((p) => p.phone),
            new Date(),
          ))
      : [];
    const blockedPhoneIds = new Set(phoneBlockRows.map((b) => b.phone));
    const phones = linkedPhones.map((p) => ({
      ...p,
      blocked: blockedPhoneIds.has(p.phone),
      blockId: phoneBlockRows.find((b) => b.phone === p.phone)?.id ?? null,
    }));

    // ---- IPs actually used by THIS customer (orders + telemetry) ----
    // Never the global block list: only addresses this customer's own orders
    // carried, plus profile telemetry. Each carries its live block state so
    // the UI can block/unblock inline.
    const ipRows = (await drizzleExtras.repository.orderIpRows(drizzleExtras.tenantId, user.id));
    const ipMap = new Map<string, { lastSeen: Date; orderCount: number; lastOrder: string | null }>();
    const touchIp = (ip: string | null, at: Date, order: string | null) => {
      if (!ip) return;
      const prev = ipMap.get(ip);
      if (prev) {
        prev.orderCount += 1;
        if (at > prev.lastSeen) {
          prev.lastSeen = at;
          prev.lastOrder = order;
        }
      } else {
        ipMap.set(ip, { lastSeen: at, orderCount: 1, lastOrder: order });
      }
    };
    for (const r of ipRows) touchIp(r.ipAddress, r.createdAt, r.displayId);
    const profileIps = (await drizzleExtras.repository
          .profileLastOrderIp(drizzleExtras.tenantId, user.id)
          .catch(() => null));
    if (profileIps?.lastOrderIp) touchIp(profileIps.lastOrderIp, user.updatedAt, null);
    const ipList = [...ipMap.keys()];
    const ipBlockRows = ipList.length
      ? (await drizzleExtras.repository.blockedIps(
            drizzleExtras.tenantId,
            ipList,
            new Date(),
          ))
      : [];
    const ips = [...ipMap.entries()].map(([ip, info]) => {
      const block = ipBlockRows.find((b) => b.ip === ip);
      return {
        ip,
        ...info,
        lastSeen: info.lastSeen.toISOString(),
        blocked: !!block,
        blockId: block?.id ?? null,
        blockReason: block?.reason ?? null,
      };
    }).sort((a, b) => b.orderCount - a.orderCount);

    // ---- Address book: shipping in serial, billing separate ----
    const addresses = (await drizzleExtras.repository.customerAddresses(
          drizzleExtras.tenantId,
          user.id,
        ));

    // ---- Performance: delivered / cancelled / success rate ----
    const statuses = (await drizzleExtras.repository.orderStatuses(drizzleExtras.tenantId));
    const deliveredIds = statuses.filter((s) => s.name === 'Delivered').map((s) => s.id);
    const cancelledIds = statuses
      .filter((s) => ['Cancelled', 'Returned', 'Return Pending', 'Damaged', 'Partial'].includes(s.name))
      .map((s) => s.id);
    const baseWhere = { customerId: user.id, trashedAt: null, kind: 'SALE' as const };
    const [deliveredCount, cancelledCount] = await Promise.all([
      deliveredIds.length
        ? (drizzleExtras.repository.orderCountByStatuses(drizzleExtras.tenantId, user.id, deliveredIds))
        : Promise.resolve(0),
      cancelledIds.length
        ? (drizzleExtras.repository.orderCountByStatuses(drizzleExtras.tenantId, user.id, cancelledIds))
        : Promise.resolve(0),
    ]);
    const totalOrders = aggregation._count;
    const totalSpent = Number(aggregation._sum.total || 0);

    return {
      // `role: 'customer'` is a compatibility literal — the profile
      // stores no role any more; reaching this line already means the
      // profile is not an org member.
      customer: { ...user, role: 'customer' },
      summary: {
        totalOrders,
        totalSpent,
        lastOrderDate: lastOrder?.createdAt || null,
      },
      stats: {
        delivered: deliveredCount,
        cancelled: cancelledCount,
        successRate: totalOrders > 0 ? Math.round((deliveredCount / totalOrders) * 100) : 0,
        avgOrderValue: totalOrders > 0 ? Math.round((totalSpent / totalOrders) * 100) / 100 : 0,
      },
      phones,
      ips,
      addresses: {
        shipping: addresses.filter((a) => a.type === 'SHIPPING'),
        billing: addresses.filter((a) => a.type === 'BILLING'),
      },
      recentOrders,
    };
  }

  async isPhoneBlocked(phone: string): Promise<boolean> {
    const normalized = normalizePhone(phone);
    if (!normalized) return false;
    const drizzle = this.drizzleRead();
    const user = (await drizzle.repository.suspendedUserByPhone(drizzle.tenantId, normalized));
    if (!user) return false;
    // A suspended STAFF profile must not block orders on its phone.
    return !(await this.isOrgMember(user.betterAuthUserId));
  }

  /**
   * Resolve a customer id from ANY linked number (primary or secondary).
   * Returns the matched customer, or null when none of the numbers is known.
   * When numbers point at DIFFERENT customers the primary-phone match wins;
   * callers that must refuse ambiguity get `conflicted: true` instead of a
   * silent pick (staff flows throw; guest flows keep the primary's owner).
   */
  async resolveCustomerIdByPhones(
    phones: (string | null | undefined)[],
  ): Promise<{ customerId: string | null; conflicted: boolean }> {
    const normalized = [...new Set(phones.map((p) => (p ? normalizePhone(p) : null)).filter(Boolean))] as string[];
    if (normalized.length === 0) return { customerId: null, conflicted: false };

    const drizzle = this.drizzleRead();
    const rows = (await drizzle.repository.customerPhonesByPhones(drizzle.tenantId, normalized));
    if (rows.length === 0) return { customerId: null, conflicted: false };

    const byPhone = new Map(rows.map((r) => [r.phone, r.customerProfileId]));
    const firstHit = byPhone.get(normalized[0]);
    if (firstHit) {
      const conflicted = rows.some((r) => r.customerProfileId !== firstHit);
      return { customerId: firstHit, conflicted };
    }
    const distinct = [...new Set(rows.map((r) => r.customerProfileId))];
    return { customerId: distinct[0] ?? null, conflicted: distinct.length > 1 };
  }

  /**
   * Link normalized numbers to a customer. The UNIQUE constraint on
   * CustomerPhone.phone is the safety net: a number owned by ANOTHER customer
   * throws ConflictException (refuse + warn) — two identities are never
   * merged through this path. Idempotent for already-linked numbers.
   */
  async linkPhones(
    customerProfileId: string,
    phones: (string | null | undefined)[],
    source: 'primary' | 'secondary' = 'secondary',
    tx?: any,
  ): Promise<string[]> {
    const normalized = [...new Set(phones.map((p) => (p ? normalizePhone(p) : null)).filter(Boolean))] as string[];
    // A caller Prisma tx pins this call to Prisma (never split a
    // write closure across pools); without one, the writes
    // closure folds check+inserts into one withTenant tx.
    if (!tx) {
      const drizzle = this.drizzleWrite();
      {
        return drizzle.repository.linkPhones(
          drizzle.tenantId,
          customerProfileId,
          normalized,
          source,
        );
      }
    }
    const client = tx;
    const linked: string[] = [];
    for (const phone of normalized) {
      const existing = await client.customerPhone.findFirst({
        where: { phone },
        select: { customerProfileId: true },
      });
      if (existing) {
        if (existing.customerProfileId !== customerProfileId) {
          throw new ConflictException(
            'This phone number is already linked to another customer.',
          );
        }
        linked.push(phone);
        continue;
      }
      await client.customerPhone.create({
        data: { customerProfileId, phone, source },
      });
      linked.push(phone);
    }
    return linked;
  }

  /** Every number linked to a customer, primary first. */
  async getLinkedPhones(customerProfileId: string): Promise<
    Array<{ phone: string; source: string; isPrimary: boolean }>
  > {
    const drizzle = this.drizzleRead();
    const parts = (await drizzle.repository.linkedPhoneParts(drizzle.tenantId, customerProfileId));
    const [profile, rows] = parts
      ? [{ phone: parts.profilePhone }, parts.rows] as const
      : await (async () => {
          const pinned = this.pinned();
          return Promise.all([
            pinned.repository.one(
              pinned.tenantId,
              'CustomerProfile',
              [['id', 'eq', customerProfileId]],
              { select: ['phone'] },
            ),
            pinned.repository.many(
              pinned.tenantId,
              'CustomerPhone',
              [['customerProfileId', 'eq', customerProfileId]],
              {
                orderBy: [
                  ['source', 'asc'],
                  ['createdAt', 'asc'],
                ],
                select: ['phone', 'source'],
              },
            ),
          ]);
        })();
    const seen = new Set<string>();
    const out: Array<{ phone: string; source: string; isPrimary: boolean }> = [];
    if (profile?.phone && normalizePhone(profile.phone)) {
      const primary = normalizePhone(profile.phone)!;
      seen.add(primary);
      out.push({ phone: primary, source: 'primary', isPrimary: true });
    }
    for (const r of rows) {
      if (seen.has(r.phone)) continue;
      seen.add(r.phone);
      out.push({
        phone: r.phone,
        source: r.source,
        isPrimary: !!profile?.phone && r.phone === normalizePhone(profile.phone),
      });
    }
    return out;
  }

  async blockPhone(id: string): Promise<void> {
    const drizzle = this.drizzleWrite();
    const user = (await drizzle.repository.userForBlock(drizzle.tenantId, id));
    if (!user || (await this.isOrgMember(user.betterAuthUserId)))
      throw new NotFoundException('Customer not found');

    {
      await drizzle.repository.setUserStatus(
        drizzle.tenantId,
        id,
        'suspended',
      );
      return;
    }
  }

  async unblockPhone(id: string): Promise<void> {
    const drizzle = this.drizzleWrite();
    const user = (await drizzle.repository.userForBlock(drizzle.tenantId, id));
    if (!user || (await this.isOrgMember(user.betterAuthUserId)))
      throw new NotFoundException('Customer not found');

    {
      await drizzle.repository.setUserStatus(
        drizzle.tenantId,
        id,
        'active',
      );
      return;
    }
  }

  async findOrCreateCustomer(
    phone: string,
    name: string,
    clientIp?: string,
    email?: string,
  ): Promise<{ id: string }> {
    let normalized = normalizePhone(phone);
    if (!normalized) {
      const cleaned = phone.replace(/[^\d+]/g, '');
      if (cleaned.length >= 7 && cleaned.length <= 15) {
        normalized = cleaned.startsWith('+') ? cleaned : '+' + cleaned;
      } else {
        throw new BadRequestException('Invalid phone number format');
      }
    }

    const nameParts = (name || '').trim().split(/\s+/);
    const firstName = nameParts[0] || 'Unknown';
    const lastName = nameParts.slice(1).join(' ') || '';

    // Typing ANY linked number (primary or secondary) resolves the same
    // customer: the link table is checked before the primary column.
    const pinned = this.pinned();
    const linked = await this.resolveCustomerIdByPhones([normalized]);
    if (linked.customerId && !linked.conflicted) {
      const owner = await pinned.repository.one(
        pinned.tenantId,
        'CustomerProfile',
        [['id', 'eq', linked.customerId]],
        { select: ['id', 'email', 'phone'] },
      );
      if (owner) {
        if (email && this.isSyntheticEmail(owner.email, owner.phone)) {
          await pinned.repository.update(
            pinned.tenantId,
            'CustomerProfile',
            owner.id,
            { email },
          );
        }
        // Backfill the primary link row for profiles predating CustomerPhone.
        await this.linkPhones(owner.id, [owner.phone], 'primary').catch(() => undefined);
        return { id: owner.id };
      }
    }

    // First, check if a CustomerProfile exists for this phone
    const existingProfile = await pinned.repository.one(
      pinned.tenantId,
      'CustomerProfile',
      [['phone', 'eq', normalized]],
    );

    if (existingProfile) {      // OWNERSHIP: an existing customer's canonical identity is NEVER rewritten
      // by a repeat checkout. This function's job is find-or-create, nothing
      // more. It previously overwrote UserProfile.firstName/lastName and
      // lastIp on EVERY guest checkout keyed only on phone, so a customer who
      // ordered once as "Rahim Uddin" and again as "Md Rahim" was silently
      // renamed. The order-time values belong on the order snapshot, and
      // lastOrderIp is maintained by the order path, not here.
      //
      // ONE NARROW EXCEPTION — synthetic placeholder → real email. We generate
      // `cust_<digits>@<domain>` addresses for customers who order without
      // giving one. That value was never the customer's own data, so replacing
      // it when they later supply a real address is enrichment, not a
      // destructive overwrite. A REAL existing email is never replaced by an
      // order — that stays an explicit profile-edit decision.
      if (email && this.isSyntheticEmail(existingProfile.email, existingProfile.phone)) {
        await pinned.repository.update(
          pinned.tenantId,
          'CustomerProfile',
          existingProfile.id,
          { email },
        );
      }
      await this.linkPhones(existingProfile.id, [existingProfile.phone], 'primary').catch(() => undefined);
      return { id: existingProfile.id };
    }

    // Check UserProfile by phone (legacy). A STAFF profile matching
    // this phone is NOT the customer — fall through to creating a
    // customer-owned profile (the old role filter did the same).
    const existingUser = await pinned.repository.one(
      pinned.tenantId,
      'UserProfile',
      [['phoneNumber', 'eq', normalized]],
    );

    if (existingUser && !(await this.isOrgMember(existingUser.betterAuthUserId))) {
      // Same rule as above: a legacy UserProfile keeps its own name/email.
      // Only the missing CustomerProfile is created.
      await pinned.repository.upsert(
        pinned.tenantId,
        'CustomerProfile',
        ['id'],
        { id: existingUser.id, phone: normalized, name, ...(email ? { email } : {}) },
        { phone: normalized },
      );
      await this.linkPhones(existingUser.id, [normalized], 'primary').catch(() => undefined);
      return { id: existingUser.id };
    }

    const phoneKey = normalized.replace(/[^\d]/g, '');
    const domain = this.getEmailDomain();
    // Identity collapse: no dummy password hash, no stored role, no
    // lastIp — the profile is a thin local record keyed by phone;
    // identity lives centrally. clientIp is kept in the signature for
    // callers but no longer stored here (lastOrderIp is maintained by
    // the order path).
    void clientIp;

    const user = await pinned.repository.create(pinned.tenantId, 'UserProfile', {
      firstName,
      lastName,
      username: `cust_${phoneKey}`,
      email: email || `cust_${phoneKey}@${domain}`,
      phoneNumber: normalized,
    });

    await pinned.repository.create(pinned.tenantId, 'UserSettings', {
      userId: user.id,
    });

    // Create CustomerProfile with same id
    await pinned.repository.create(pinned.tenantId, 'CustomerProfile', {
      id: user.id,
      phone: normalized,
      name,
      ...(email ? { email } : {}),
    });
    await this.linkPhones(user.id, [normalized], 'primary').catch(() => undefined);

    return { id: user.id };
  }

  /**
   * Address book for the detail page (shipping serial + billing separate).
   * Legacy customers may have no CustomerProfile row — then there is simply
   * no book, never an error.
   */
  async getAddresses(customerProfileId: string) {
    const drizzle = this.drizzleRead();
    const addresses = (await drizzle.repository.customerAddresses(drizzle.tenantId, customerProfileId));
    return {
      shipping: addresses.filter((a) => a.type === 'SHIPPING'),
      billing: addresses.filter((a) => a.type === 'BILLING'),
    };
  }

  async getOrderSummary(phoneNumber: string) {
    const normalized = normalizePhone(phoneNumber);
    if (!normalized) return null;

    const select = {
      id: true,
      firstName: true,
      lastName: true,
      phoneNumber: true,
      betterAuthUserId: true,
    } as const;
    // Match every stored form (+880…/880…/01…), not just the normalised
    // one, and fall back to the link table so a SECONDARY number typed
    // at order time resolves the same customer the list search finds.
    // Previously both cases returned null ("new customer") for a known
    // customer.
    const drizzle = this.drizzleRead();
    const variants = phoneVariants(normalized);
    let user = (await drizzle.repository.summaryUser(drizzle.tenantId, { variants }));
    if (!user) {
      const linked = (await drizzle.repository.linkedCustomerIdByVariants(drizzle.tenantId, variants));
      if (linked) {
        user = (await drizzle.repository.summaryUser(drizzle.tenantId, {
              id: linked.customerProfileId,
            }));
      }
    }

    if (!user) return null;
    if (await this.isOrgMember(user.betterAuthUserId)) return null;

    const statuses = (await drizzle.repository.orderStatuses(drizzle.tenantId));
    const deliveredIds = statuses.filter(s => s.name === 'Delivered').map(s => s.id);
    const cancelledIds = statuses.filter(s =>
      ['Cancelled', 'Returned', 'Return Pending', 'Damaged', 'Partial'].includes(s.name),
    ).map(s => s.id);

    const money = this.drizzleMoney();
    const moneyPromise = (money.repository.orderMoneySummary(money.tenantId, user.id, false));
    const [{ aggregation, recentOrders }, deliveredCount, cancelledCount] =
      await Promise.all([
        moneyPromise,
      deliveredIds.length > 0
        ? (drizzle.repository.orderCountByStatuses(drizzle.tenantId, user.id, deliveredIds))
        : Promise.resolve(0),
      cancelledIds.length > 0
        ? (drizzle.repository.orderCountByStatuses(drizzle.tenantId, user.id, cancelledIds))
        : Promise.resolve(0),
      ]);

    const totalSales = aggregation._count;
    const successRate = totalSales > 0 ? Math.round((deliveredCount / totalSales) * 100) : 0;
    const failRate = totalSales > 0 ? Math.round((cancelledCount / totalSales) * 100) : 0;

    return {
      customer: user,
      summary: {
        totalOrders: totalSales,
        totalSpent: Number(aggregation._sum.total || 0),
        lastOrderDate: recentOrders[0]?.createdAt || null,
        delivered: deliveredCount,
        cancelled: cancelledCount,
        successRate,
        failRate,
      },
      recentOrders,
    };
  }
}
