//! Tenancy has no SQL leg: Node resolve/refresh read the
//! in-memory TenantRegistryService snapshot (platform registry
//! poll), mirrored here by tenant_middleware::TenantRegistry.
