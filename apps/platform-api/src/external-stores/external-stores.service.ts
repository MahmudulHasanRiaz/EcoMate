import {
  BadGatewayException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from "@nestjs/common";
import { AuditService } from "../common/audit.service";
import {
  ClosureFlagsService,
  InjectClosureFlags,
  InjectPlatformDatabase,
  PLATFORM_CLOSURE_REGISTRY,
  PLATFORM_PURPOSE_ROLES,
  PlatformDatabaseService,
  mintOperatorContext,
  mintSystemContext,
  type PlatformClosureKey,
  type PlatformPurpose,
  type PlatformRole,
} from "../database";
import { PlatformPrismaService } from "../prisma/prisma.service";
import {
  ClaimBindingDto,
  type StoreProviderSlug,
} from "./dto/claim-binding.dto";
import type { SyncReportDto } from "./dto/sync-report.dto";
import type { SettableBindingStatus } from "./dto/update-binding-status.dto";
import { correlationHeaders } from "../observability/request-context";
import {
  bindingByStoreId,
  deleteBindingRow,
  deletePendingBinding,
  ExpireGateEmpty,
  expirePendingBindings as expirePendingBindingsSql,
  forceUnbindPreReadRow,
  syncReportBindingRow,
  insertBindingOnConflictDoNothing,
  resolveBindingByProviderDomain,
  resolveBindingByStoreId,
  tenantExistsForBinding,
  updateBindingStatus,
} from "./external-stores.drizzle";

/**
 * Coordinator registration pending (shared files, P3 integration):
 * closure 'external-stores.reads' in closure-flags.registry,
 * purpose 'external-stores.read' in PLATFORM_PURPOSES +
 * PLATFORM_PURPOSE_ROLES (PLATFORM_READ_ROLES) +
 * PLATFORM_PURPOSE_DEFAULT_OPERATION_CLASS ('read') +
 * context.ts assertOperationClass (['read']), and env
 * PLATFORM_DRIZZLE_CLOSURE_EXTERNAL_STORES_READS pass-throughs
 * (compose/.env.example/platform .env.example/portainer), default
 * OFF. Registration must land in the same integration commit:
 * until then isEnabled throws on the unknown key in dev/test
 * (warn + Prisma in production) and mint throws on the unknown
 * purpose — both fail closed, never silently enable. The casts
 * below only keep this batch compilable in parallel; remove them
 * at registration.
 */
const READS_CLOSURE = "external-stores.reads" as PlatformClosureKey;
const READ_PURPOSE = "external-stores.read" as PlatformPurpose;
// Coordinator integration (P4-C): register 'external-stores.writes'
// + 'external-stores.write' purpose (NO operator roles — system
// identity only; forceUnbind stays Prisma-pinned, see below;
// default 'write', assertOperationClass ['write']) +
// PLATFORM_DRIZZLE_CLOSURE_EXTERNAL_STORES_WRITES env companions,
// together. Until then the registry guard keeps writes on Prisma.
// D1 divergence, stated: Prisma claim/release/updateStatus wrote
// NO audit row; the SQL path MUST audit in-tx fail-closed, so
// flag-ON adds one SYSTEM AuditLog row per operation (fingerprint
// never included). No double audit: Prisma path unchanged.
const WRITES_CLOSURE = "external-stores.writes" as PlatformClosureKey;
const WRITE_PURPOSE = "external-stores.write" as PlatformPurpose;

/** A PENDING binding that never completes expires after 10 minutes (§3.4). */
export const PENDING_BINDING_TTL_MS = 10 * 60_000;
/** Sweep tick — same setInterval pattern as the tenant purge sweep. */
const PENDING_SWEEP_INTERVAL_MS = 60_000;

/** Generic 409 for any claim collision — no identifying data (§3.12.5). */
export const STORE_ALREADY_BOUND = "STORE_ALREADY_BOUND";
/** Generic 404 for any unknown binding — no oracle for store ids (§3.3). */
const BINDING_NOT_FOUND = "External store not found";

/** Backend call timeout — same value as the tenant-lifecycle purge hook. */
const FETCH_TIMEOUT_MS = 30_000;

/** Tenant-backend base URL — same shape as tenant-lifecycle.service.ts. */
function apiBase(): string {
  const configured = (
    process.env.TENANT_BACKEND_URL || "http://tenant-api:4000/api"
  ).replace(/\/+$/, "");
  return configured.endsWith("/api") ? configured : `${configured}/api`;
}

/**
 * Platform-side external-store bindings (Phase 9 §3.4, §3.12.4).
 *
 * This is the GLOBAL registry the tenant backend's ExternalStoreResolver
 * reads: a store identity (fingerprint / provider+domain) belongs to
 * exactly one tenant, enforced by the DB uniques — RLS cannot do this
 * because the resolver runs BEFORE any tenant context exists.
 *
 * Lifecycle: claim (PENDING) → connect succeeds → ACTIVE; disconnect →
 * DISCONNECTED (row RETAINED, ruling D9 — reconnect reuses it); tenant
 * purge or operator force-unbind deletes it. A PENDING row that never
 * completes expires after 10 minutes (sweep below).
 *
 * The tenant backend is the only caller of the internal endpoints
 * (InternalServiceGuard); the operator force-unbind goes through the
 * console tenants controller.
 */
@Injectable()
export class ExternalStoresService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ExternalStoresService.name);
  private sweepTimer?: NodeJS.Timeout;

  constructor(
    private readonly prisma: PlatformPrismaService,
    private readonly audit: AuditService,
    // Platform P3-C dual-path (flag OFF = Prisma byte-identical).
    // Optional for direct-construction specs; Nest injects once the
    // coordinator imports PlatformDatabaseModule + ClosureFlagsModule
    // and registers the closure/purpose (see READS_CLOSURE note).
    @Optional()
    @InjectPlatformDatabase()
    private readonly platformDb?: PlatformDatabaseService,
    @Optional()
    @InjectClosureFlags()
    private readonly closureFlags?: ClosureFlagsService,
  ) {}

  private readsEnabled(): boolean {
    return !!(this.platformDb && this.closureFlags?.isEnabled(READS_CLOSURE));
  }

  private writesEnabled(): boolean {
    return !!(
      this.platformDb &&
      this.closureFlags &&
      WRITES_CLOSURE in PLATFORM_CLOSURE_REGISTRY &&
      this.closureFlags.isEnabled(WRITES_CLOSURE)
    );
  }

  private internalWriteCtx() {
    // Tenant id comes from the DTO, so it is NOT put in the
    // context; the audit descriptor carries it from the row.
    return mintSystemContext({
      job: "internal-external-stores",
      purpose: WRITE_PURPOSE,
      operationClass: "write",
    });
  }

  /**
   * Internal tenant-backend resolve: service-token caller, no
   * operator — system identity, never a fake operator (D2). The
   * tenant is unknown until the lookup returns, so no tenantIds.
   */
  private internalCtx() {
    return mintSystemContext({
      job: "internal-external-stores",
      purpose: READ_PURPOSE,
      operationClass: "read",
    });
  }

  onModuleInit(): void {
    // PENDING sweep: a platform-api interval (build decision — the
    // runPerTenant/cron pattern is for per-tenant work; this is one
    // global deleteMany, so an interval like the purge sweep is the
    // lighter fit). Idempotent: only PENDING rows older than the TTL
    // match, so a double run (or a manual re-run) is a no-op.
    this.sweepTimer = setInterval(() => {
      void this.expirePendingBindings().catch((err) =>
        this.logger.error(
          `Pending binding sweep failed: ${
            err instanceof Error ? err.message : String(err)
          }`,
        ),
      );
    }, PENDING_SWEEP_INTERVAL_MS);
    this.sweepTimer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
  }

  /** Normalise a domain the same way the backend's store-identity does for case/whitespace. */
  private normaliseDomain(domain: string | null | undefined): string | null {
    const trimmed = domain?.trim().toLowerCase();
    return trimmed ? trimmed : null;
  }

  private normaliseOptional(value: string | null | undefined): string | null {
    const trimmed = value?.trim();
    return trimmed ? trimmed : null;
  }

  /**
   * Resolve a storeId to its tenant (ExternalStoreResolver's first
   * lookup). Returns the binding status too — the resolver decides what
   * each status means (PENDING/ACTIVE resolve; DISCONNECTED/BLOCKED do
   * not). Generic 404 for unknown ids: the UUID must not become an
   * oracle for store existence.
   */
  async resolveByStoreId(storeId: string): Promise<{
    tenantId: string;
    status: string;
  }> {
    if (this.readsEnabled()) {
      const binding = await this.platformDb!.withPlatform(
        this.internalCtx(),
        (tx) => resolveBindingByStoreId(tx, storeId),
      );
      if (!binding) throw new NotFoundException(BINDING_NOT_FOUND);
      return { tenantId: binding.tenantId, status: binding.status };
    }
    const binding = await this.prisma.tenantExternalStoreBinding.findUnique({
      where: { storeId },
      select: { tenantId: true, status: true },
    });
    if (!binding) throw new NotFoundException(BINDING_NOT_FOUND);
    return { tenantId: binding.tenantId, status: binding.status };
  }

  /**
   * Resolve a shop domain to its tenant (Shopify install landing +
   * webhook intake when only the shop domain is known). Same generic
   * 404 — a wrong domain and an unbound domain are indistinguishable.
   */
  async resolveByProviderDomain(
    provider: StoreProviderSlug,
    domain: string,
  ): Promise<{ tenantId: string; status: string }> {
    const domainNormalised = this.normaliseDomain(domain);
    if (!domainNormalised) throw new NotFoundException(BINDING_NOT_FOUND);
    if (this.readsEnabled()) {
      const binding = await this.platformDb!.withPlatform(
        this.internalCtx(),
        (tx) => resolveBindingByProviderDomain(tx, provider, domainNormalised),
      );
      if (!binding) throw new NotFoundException(BINDING_NOT_FOUND);
      return { tenantId: binding.tenantId, status: binding.status };
    }
    const binding = await this.prisma.tenantExternalStoreBinding.findFirst({
      where: { provider, domainNormalised },
      select: { tenantId: true, status: true },
    });
    if (!binding) throw new NotFoundException(BINDING_NOT_FOUND);
    return { tenantId: binding.tenantId, status: binding.status };
  }

  /**
   * Claim a binding for a pre-generated storeId. The DB uniques
   * (fingerprint, provider+domain, storeId PK) are the arbiters — a
   * pre-check cannot replace the P2002 catch (a concurrent claim could
   * land between check and insert). Any collision is the same generic
   * 409 with no identifying data.
   *
   * Idempotent retry: if the SAME tenant re-claims the SAME storeId
   * with the SAME fingerprint while the row is still PENDING (a crash
   * between claim and tenant insert, retried), the existing row is
   * returned instead of a 409 — the caller already knows all three
   * values, so this leaks nothing.
   */
  async claim(dto: ClaimBindingDto) {
    if (this.writesEnabled()) {
      const data = {
        storeId: dto.storeId,
        tenantId: dto.tenantId,
        provider: dto.provider,
        providerStoreId: this.normaliseOptional(dto.providerStoreId),
        domainNormalised: this.normaliseDomain(dto.domainNormalised),
        identityFingerprint: dto.identityFingerprint.toLowerCase(),
      };
      const result = await this.platformDb!.withPlatform(
        this.internalWriteCtx(),
        async (tx) => {
          if (!(await tenantExistsForBinding(tx, dto.tenantId))) {
            throw new NotFoundException("Tenant not found");
          }
          const inserted = await insertBindingOnConflictDoNothing(tx, data);
          if (inserted) return { binding: inserted, idempotent: false };
          // Collision (no tx abort — ON CONFLICT DO NOTHING):
          // exact Prisma-path idempotent-retry / generic-409 logic.
          const existing = await bindingByStoreId(tx, dto.storeId);
          if (
            existing &&
            existing.tenantId === dto.tenantId &&
            existing.identityFingerprint === data.identityFingerprint &&
            existing.status === "PENDING"
          ) {
            return { binding: existing, idempotent: true };
          }
          throw new ConflictException(STORE_ALREADY_BOUND);
        },
        {
          audit: (r) => ({
            action: "external_store.claim",
            entity: "TenantExternalStoreBinding",
            entityId: r.binding.storeId,
            tenantId: r.binding.tenantId,
            after: {
              provider: r.binding.provider,
              domainNormalised: r.binding.domainNormalised,
              status: r.binding.status,
              idempotent: r.idempotent,
            },
          }),
        },
      );
      return result.binding;
    }
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: dto.tenantId },
      select: { id: true },
    });
    if (!tenant) throw new NotFoundException("Tenant not found");

    const data = {
      storeId: dto.storeId,
      tenantId: dto.tenantId,
      provider: dto.provider,
      providerStoreId: this.normaliseOptional(dto.providerStoreId),
      domainNormalised: this.normaliseDomain(dto.domainNormalised),
      identityFingerprint: dto.identityFingerprint.toLowerCase(),
    };
    try {
      return await this.prisma.tenantExternalStoreBinding.create({ data });
    } catch (err: any) {
      if (err?.code !== "P2002") throw err;
      // Idempotent retry (same tenant + storeId + fingerprint, PENDING).
      const existing = await this.prisma.tenantExternalStoreBinding.findUnique({
        where: { storeId: dto.storeId },
      });
      if (
        existing &&
        existing.tenantId === dto.tenantId &&
        existing.identityFingerprint === data.identityFingerprint &&
        existing.status === "PENDING"
      ) {
        return existing;
      }
      throw new ConflictException(STORE_ALREADY_BOUND);
    }
  }

  /**
   * Release a PENDING binding (connect-flow failure path: claim
   * succeeded but the tenant Store insert failed). PENDING-only — an
   * ACTIVE binding is a live store and must never be released this
   * way; disconnect (status update) or operator force-unbind covers
   * those paths.
   */
  async release(
    storeId: string,
  ): Promise<{ released: boolean; storeId: string }> {
    if (this.writesEnabled()) {
      await this.platformDb!.withPlatform(
        this.internalWriteCtx(),
        async (tx) => {
          const deleted = await deletePendingBinding(tx, storeId);
          if (!deleted) throw new NotFoundException(BINDING_NOT_FOUND);
          return deleted;
        },
        {
          audit: (r) => ({
            action: "external_store.release",
            entity: "TenantExternalStoreBinding",
            entityId: r.storeId,
            tenantId: r.tenantId,
          }),
        },
      );
      return { released: true, storeId };
    }
    const deleted = await this.prisma.tenantExternalStoreBinding.deleteMany({
      where: { storeId, status: "PENDING" },
    });
    if (deleted.count === 0) throw new NotFoundException(BINDING_NOT_FOUND);
    return { released: true, storeId };
  }

  /** Status update from the tenant backend (connect success, disconnect). */
  async updateStatus(storeId: string, status: SettableBindingStatus) {
    if (this.writesEnabled()) {
      return this.platformDb!.withPlatform(
        this.internalWriteCtx(),
        async (tx) => {
          const updated = await updateBindingStatus(tx, storeId, status);
          if (!updated) throw new NotFoundException(BINDING_NOT_FOUND);
          return updated;
        },
        {
          audit: (r) => ({
            action: "external_store.status",
            entity: "TenantExternalStoreBinding",
            entityId: r.storeId,
            tenantId: r.tenantId,
            after: { status: r.status },
          }),
        },
      );
    }
    const updated = await this.prisma.tenantExternalStoreBinding.updateMany({
      where: { storeId },
      data: { status },
    });
    if (updated.count === 0) throw new NotFoundException(BINDING_NOT_FOUND);
    return this.prisma.tenantExternalStoreBinding.findUnique({
      where: { storeId },
    });
  }

  /**
   * Sync-health report from the tenant backend (console panel data).
   * P11-B dual-path (external-stores.writes SYSTEM, flag OFF =
   * Prisma below): D1 audit per report is the stated flip
   * divergence (audit volume) for Boss/coordinator.
   */
  async syncReport(storeId: string, dto: SyncReportDto) {
    if (this.writesEnabled()) {
      const result = await this.platformDb!.withPlatform(
        this.internalWriteCtx(),
        async (tx) => {
          const updated = await syncReportBindingRow(
            tx,
            storeId,
            dto.lastSyncAt ? new Date(dto.lastSyncAt) : new Date(),
            dto.lastError,
          );
          if (!updated) throw new NotFoundException(BINDING_NOT_FOUND);
          return updated;
        },
        {
          audit: (r) => ({
            action: "external_store.sync_report",
            entity: "TenantExternalStoreBinding",
            entityId: r.storeId,
            tenantId: r.tenantId,
            after: { lastError: r.lastError },
          }),
        },
      );
      return {
        storeId: result.storeId,
        lastSyncAt: result.lastSyncAt,
        lastError: result.lastError,
      };
    }
    const updated = await this.prisma.tenantExternalStoreBinding.updateMany({
      where: { storeId },
      data: {
        lastSyncAt: dto.lastSyncAt ? new Date(dto.lastSyncAt) : new Date(),
        ...(dto.lastError !== undefined ? { lastError: dto.lastError } : {}),
      },
    });
    if (updated.count === 0) throw new NotFoundException(BINDING_NOT_FOUND);
    return this.prisma.tenantExternalStoreBinding.findUnique({
      where: { storeId },
      select: { storeId: true, lastSyncAt: true, lastError: true },
    });
  }

  /**
   * P6-D: dual-path gated sweep (see branch below); syncReport
   * stays pinned (audit per report).
   *
   * Delete PENDING bindings older than the 10-minute TTL. Returns the
   * number expired (0 is the normal case). Called by the sweep timer;
   * public so the console jobs / tests can trigger it directly.
   */
  async expirePendingBindings(): Promise<{ expired: number }> {
    const cutoff = new Date(Date.now() - PENDING_BINDING_TTL_MS);
    // external-stores.writes harder subset (P6-D): gated sweep —
    // gate-empty rolls back with no audit row; a non-empty sweep
    // deletes + audits in one tx (D1, SYSTEM actor).
    if (this.writesEnabled()) {
      try {
        const result = await this.platformDb!.withPlatform(
          this.internalWriteCtx(),
          (tx) => expirePendingBindingsSql(tx, cutoff),
          {
            audit: (r) => ({
              action: "external_store.pending_expire",
              entity: "TenantExternalStoreBinding",
              entityId: null,
              after: { expired: r.expired },
            }),
          },
        );
        if (result.expired > 0) {
          this.logger.log(
            `Expired ${result.expired} pending external-store binding(s) older than 10 minutes`,
          );
        }
        return result;
      } catch (err) {
        if (err instanceof ExpireGateEmpty) return { expired: 0 };
        throw err;
      }
    }
    const deleted = await this.prisma.tenantExternalStoreBinding.deleteMany({
      where: { status: "PENDING", createdAt: { lt: cutoff } },
    });
    if (deleted.count > 0) {
      this.logger.log(
        `Expired ${deleted.count} pending external-store binding(s) older than 10 minutes`,
      );
    }
    return { expired: deleted.count };
  }

  /**
   * P11-B pre-read leg dual-path (external-stores.reads,
   * operator-conditional). Packet27-B delete+audit leg:
   * external tenant-backend fetch + INTERNAL_SERVICE_SECRET
   * still runs before the delete (never inside a tx); the
   * delete + D1 audit then commit in one withPlatform tx
   * under the operator identity (SUPERADMIN attribution
   * preserved). COORDINATOR: add 'SUPERADMIN' to
   * PLATFORM_PURPOSE_ROLES['external-stores.write'] (today
   * system-only []); until that lands the role-registration
   * guard below keeps this leg on Prisma even with
   * external-stores.writes ON — fail-to-Prisma, never a mint
   * throw. Divergence: Prisma delete+audit were two steps
   * (audit fail-open after delete); SQL is atomic fail-closed,
   * and a binding gone/re-claimed between release and delete
   * answers the generic 404 instead of Prisma's P2025 500.
   *
   * Operator force-unbind (console): releases the store's identity on
   * BOTH sides, freeing the fingerprint for another tenant (§8.2.2).
   * The tenant-DB Store row keeps its history (mappings, sync runs,
   * credentials) — only its globally-unique identity columns are
   * cleared, via the backend internal endpoint. The release runs FIRST
   * and fails closed: a backend failure leaves the binding intact and
   * the operator retries, so a deleted binding always means a freed
   * fingerprint. Audited; SUPERADMIN-only at the controller.
   */
  async forceUnbind(
    tenantId: string,
    storeId: string,
    actorId?: string,
    actor?: { id: string; role: string },
  ): Promise<{ unbound: boolean; storeId: string }> {
    let binding: {
      tenantId: string;
      provider: string;
      domainNormalised: string | null;
      status: string;
    } | null;
    let tenantSlug: string | null | undefined;
    if (this.readsEnabled() && actor?.id && actor?.role) {
      const preRead = await this.platformDb!.withPlatform(
        mintOperatorContext({
          operatorId: actor.id,
          role: actor.role as PlatformRole,
          purpose: READ_PURPOSE,
          operationClass: "read",
        }),
        (tx) => forceUnbindPreReadRow(tx, tenantId, storeId),
      );
      binding = preRead.binding;
      tenantSlug = preRead.tenantSlug;
    } else {
      binding = await this.prisma.tenantExternalStoreBinding.findUnique({
        where: { storeId },
      });
    }
    if (!binding || binding.tenantId !== tenantId) {
      throw new NotFoundException(BINDING_NOT_FOUND);
    }
    await this.releaseTenantStoreIdentity(tenantId, storeId, tenantSlug);
    if (
      this.writesEnabled() &&
      actor?.id &&
      actor?.role &&
      (PLATFORM_PURPOSE_ROLES[WRITE_PURPOSE] as readonly string[]).includes(
        actor.role,
      )
    ) {
      const deleted = await this.platformDb!.withPlatform(
        mintOperatorContext({
          operatorId: actor.id,
          role: actor.role as PlatformRole,
          purpose: WRITE_PURPOSE,
          operationClass: "write",
          tenantIds: [tenantId],
        }),
        async (tx) => {
          const row = await deleteBindingRow(tx, tenantId, storeId);
          // Throw inside the tx: rollback, no audit row for a
          // no-op delete (D1 — audit only with the mutation).
          if (!row) throw new NotFoundException(BINDING_NOT_FOUND);
          return row;
        },
        {
          audit: (row) => ({
            tenantId,
            action: "tenant.external_store.unbind",
            entity: "TenantExternalStoreBinding",
            entityId: storeId,
            before: {
              provider: row.provider,
              domainNormalised: row.domainNormalised,
              status: row.status,
            },
          }),
        },
      );
      void deleted;
      return { unbound: true, storeId };
    }
    await this.prisma.tenantExternalStoreBinding.delete({
      where: { storeId },
    });
    await this.audit.record({
      actorId,
      tenantId,
      action: "tenant.external_store.unbind",
      entity: "TenantExternalStoreBinding",
      entityId: storeId,
      before: {
        provider: binding.provider,
        domainNormalised: binding.domainNormalised,
        status: binding.status,
      },
    });
    return { unbound: true, storeId };
  }

  /**
   * D-1: clear the tenant-side Store row's identity (fingerprint +
   * domain → NULL, status → DISCONNECTED) via the backend internal
   * endpoint. Same coordination pattern as the tenant-lifecycle purge
   * hook: `x-platform-service-token` + INTERNAL_SERVICE_SECRET, explicit
   * tenant id + slug in the body, backend runs it in that tenant's
   * context. A missing store row is NOT an error (the backend returns
   * `{ released: false }` with 200 — the fingerprint is already free);
   * only transport / non-2xx failures throw, and they throw BEFORE the
   * binding is deleted so the unbind can be retried cleanly.
   */
  private async releaseTenantStoreIdentity(
    tenantId: string,
    storeId: string,
    knownSlug?: string | null,
  ): Promise<void> {
    // knownSlug from the P11-B pre-read leg (undefined = Prisma
    // read here, byte-identical; null = tenant gone).
    const tenant =
      knownSlug !== undefined
        ? knownSlug === null
          ? null
          : { slug: knownSlug }
        : await this.prisma.tenant.findUnique({
            where: { id: tenantId },
            select: { slug: true },
          });
    if (!tenant) throw new NotFoundException("Tenant not found");

    const secret = process.env.INTERNAL_SERVICE_SECRET;
    if (!secret) {
      throw new BadGatewayException(
        "INTERNAL_SERVICE_SECRET is not configured; external-store force-unbind is unavailable",
      );
    }
    try {
      const response = await fetch(
        `${apiBase()}/internal/stores/${storeId}/release-identity`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-platform-service-token": secret,
            ...correlationHeaders(),
          },
          body: JSON.stringify({ tenantId, slug: tenant.slug }),
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        },
      );
      if (!response.ok) {
        throw new Error(`store identity release HTTP ${response.status}`);
      }
    } catch (err) {
      throw new BadGatewayException(
        `Store identity release failed: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }
}
