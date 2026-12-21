//! SQL port spec (no queries yet — honest skeleton): Store rows
//! tenant-predicated + RLS GUC via with_tenant; credentials
//! encrypted at rest, never selected in reads; identity
//! fingerprint unique (kind, domainNormalised); sync runs/attempts/
//! issues/overrides tables per Node stores-*-drizzle.repository.ts.
//! Column shapes must be verified against DDL at golden pass.
