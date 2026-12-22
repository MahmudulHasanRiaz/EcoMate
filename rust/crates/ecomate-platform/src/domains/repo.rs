//! SQL port spec (platform DB, with_platform + audit sink):
//! TenantDomain rows + domain config settings; probe/redirect/tls-ask are edge reads (host -> tenant, fail closed).
//! No SQL executed yet; shapes mirror Node DTOs at leg landing.
