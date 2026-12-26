//! MFA policy resolver shared by platform (saas-api), tenant-api
//! and auth. One vocabulary, one hierarchy, tested as a matrix:
//!
//! - Policy values: `required` | `optional` | `disabled`.
//!   Platform tenant-force additionally allows `inherit`.
//! - Hierarchy for tenant owner/admin: platform force (when not
//!   `inherit`) > tenant policy > default (`optional`).
//! - `AUTH_SUPERADMIN_MFA_REQUIRED=false` (Boss kill switch) makes
//!   SUPERADMIN effective `optional` with NO setup prompt, even
//!   when the stored platform policy says `required`.
//! - Disable is forbidden when ANY held context is `required`;
//!   enable is forbidden only when EVERY held context is
//!   `disabled` (multi-context strictest-for-disable). A
//!   `disabled` policy never deletes an existing enrolment; the
//!   sign-in challenge stays until the user disables it.
//! - Required-not-enrolled gate applies only after an EXPLICIT
//!   policy write + `graceDays` (`updatedAt + graceDays`). A
//!   never-written policy (defaults, no `updatedAt`) is
//!   prompt-only and NEVER hard-blocks: current operators must
//!   not be locked out by a default they never chose (Boss
//!   no-lockout rule). The first explicit write starts grace
//!   and triggers the notification mail. Tenant policies always
//!   carry `updatedAt` once written; unwritten = `optional`.

use serde_json::{Map, Value, json};

/// Platform roles (console operators).
pub const PLATFORM_ROLES: [&str; 4] = ["SUPERADMIN", "BILLING", "SUPPORT", "READONLY"];
/// Tenant roles in policy shape (owner = backend `superadmin`).
pub const TENANT_ROLES: [&str; 6] = [
    "owner",
    "admin",
    "employee",
    "cashier",
    "packing_assistant",
    "customer",
];
/// Tenant roles whose `required` is clamped to `optional`
/// server-side: only owner/admin may be forced by a tenant.
pub const TENANT_CLAMPED_ROLES: [&str; 4] =
    ["employee", "cashier", "packing_assistant", "customer"];
/// Default grace period in days.
pub const DEFAULT_GRACE_DAYS: i64 = 7;
/// Grace bounds accepted on write.
pub const MAX_GRACE_DAYS: i64 = 365;

/// One MFA policy value.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MfaPolicy {
    /// Must enrol; disable forbidden; gate after grace.
    Required,
    /// May enrol; prompt only for platform roles + tenant
    /// owner/admin.
    Optional,
    /// May not enrol (when every context is disabled); existing
    /// enrolment is kept and still challenged.
    Disabled,
}

impl MfaPolicy {
    /// Parse the wire value.
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "required" => Some(Self::Required),
            "optional" => Some(Self::Optional),
            "disabled" => Some(Self::Disabled),
            _ => None,
        }
    }
    /// Wire value.
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Required => "required",
            Self::Optional => "optional",
            Self::Disabled => "disabled",
        }
    }
}

/// Platform force over a tenant role: `inherit` = tenant decides.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MfaForce {
    /// Tenant policy decides.
    Inherit,
    /// Platform value wins over the tenant value, both ways
    /// (force `disabled` beats tenant `required` and vice versa).
    Forced(MfaPolicy),
}

impl MfaForce {
    /// Parse the wire value.
    pub fn parse(raw: &str) -> Option<Self> {
        if raw == "inherit" {
            Some(Self::Inherit)
        } else {
            MfaPolicy::parse(raw).map(Self::Forced)
        }
    }
    /// Wire value.
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Inherit => "inherit",
            Self::Forced(p) => p.as_str(),
        }
    }
}

/// Stored platform policy (`PlatformSetting` key `mfa_policy`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PlatformMfaPolicy {
    /// Per platform role, index-aligned with [`PLATFORM_ROLES`].
    pub platform: [MfaPolicy; 4],
    /// Force over tenant owner / admin.
    pub tenant_force_owner: MfaForce,
    /// Force over tenant admin.
    pub tenant_force_admin: MfaForce,
    /// Grace days before the required-not-enrolled gate bites.
    pub grace_days: i64,
    /// Unix seconds of last write; `None` = never written
    /// (defaults in force).
    pub updated_at: Option<i64>,
}

impl Default for PlatformMfaPolicy {
    fn default() -> Self {
        Self {
            platform: [MfaPolicy::Required; 4],
            tenant_force_owner: MfaForce::Inherit,
            tenant_force_admin: MfaForce::Inherit,
            grace_days: DEFAULT_GRACE_DAYS,
            updated_at: None,
        }
    }
}

impl PlatformMfaPolicy {
    /// Policy for a platform role; unknown role = `optional`
    /// (no context held, never invent a requirement).
    pub fn for_platform_role(&self, role: &str) -> MfaPolicy {
        PLATFORM_ROLES
            .iter()
            .position(|r| *r == role)
            .map(|i| self.platform[i])
            .unwrap_or(MfaPolicy::Optional)
    }

    /// Force for a tenant role (`owner`/`admin` only).
    pub fn force_for_tenant_role(&self, role: &str) -> MfaForce {
        match role {
            "owner" => self.tenant_force_owner,
            "admin" => self.tenant_force_admin,
            _ => MfaForce::Inherit,
        }
    }

    /// Contract JSON: `{platform:{…},tenantForce:{owner,admin},
    /// graceDays,updatedAt}` (`updatedAt` unix seconds or null;
    /// extra field beyond the minimum contract, consumers read
    /// the named fields).
    pub fn to_json(&self) -> Value {
        let mut platform = Map::new();
        for (i, role) in PLATFORM_ROLES.iter().enumerate() {
            platform.insert(role.to_string(), json!(self.platform[i].as_str()));
        }
        json!({
            "platform": Value::Object(platform),
            "tenantForce": {
                "owner": self.tenant_force_owner.as_str(),
                "admin": self.tenant_force_admin.as_str(),
            },
            "graceDays": self.grace_days,
            "updatedAt": self.updated_at,
        })
    }

    /// Tolerant read of a stored value: missing/invalid fields
    /// fall back to defaults field-by-field (a corrupt row must
    /// never widen access beyond the default `required`).
    pub fn from_json(value: &Value) -> Self {
        let mut out = Self::default();
        if let Some(platform) = value.get("platform").and_then(Value::as_object) {
            for (i, role) in PLATFORM_ROLES.iter().enumerate() {
                if let Some(p) = platform
                    .get(*role)
                    .and_then(Value::as_str)
                    .and_then(MfaPolicy::parse)
                {
                    out.platform[i] = p;
                }
            }
        }
        if let Some(force) = value.get("tenantForce").and_then(Value::as_object) {
            if let Some(f) = force
                .get("owner")
                .and_then(Value::as_str)
                .and_then(MfaForce::parse)
            {
                out.tenant_force_owner = f;
            }
            if let Some(f) = force
                .get("admin")
                .and_then(Value::as_str)
                .and_then(MfaForce::parse)
            {
                out.tenant_force_admin = f;
            }
        }
        if let Some(days) = value.get("graceDays").and_then(Value::as_i64) {
            out.grace_days = days.clamp(0, MAX_GRACE_DAYS);
        }
        out.updated_at = value.get("updatedAt").and_then(Value::as_i64);
        out
    }

    /// Strict PATCH merge: partial sections merge over `self`;
    /// unknown keys/values are an error (never silently dropped).
    /// Returns the merged policy; caller stamps `updated_at`.
    pub fn merge_patch(&self, body: &Value) -> Result<Self, String> {
        let obj = body
            .as_object()
            .ok_or_else(|| "body must be an object".to_string())?;
        let mut out = self.clone();
        for (key, section) in obj {
            match key.as_str() {
                "platform" => {
                    let section = section
                        .as_object()
                        .ok_or_else(|| "platform must be an object".to_string())?;
                    for (role, raw) in section {
                        let idx = PLATFORM_ROLES
                            .iter()
                            .position(|r| r == role)
                            .ok_or_else(|| format!("unknown platform role: {role}"))?;
                        out.platform[idx] =
                            raw.as_str().and_then(MfaPolicy::parse).ok_or_else(|| {
                                format!("platform.{role} must be required, optional or disabled")
                            })?;
                    }
                }
                "tenantForce" => {
                    let section = section
                        .as_object()
                        .ok_or_else(|| "tenantForce must be an object".to_string())?;
                    for (role, raw) in section {
                        let parsed = raw.as_str().and_then(MfaForce::parse).ok_or_else(|| {
                            format!(
                                "tenantForce.{role} must be inherit, required, optional or disabled"
                            )
                        })?;
                        match role.as_str() {
                            "owner" => out.tenant_force_owner = parsed,
                            "admin" => out.tenant_force_admin = parsed,
                            _ => return Err(format!("unknown tenantForce role: {role}")),
                        }
                    }
                }
                "graceDays" => {
                    let days = section
                        .as_i64()
                        .ok_or_else(|| "graceDays must be an integer".to_string())?;
                    if !(0..=MAX_GRACE_DAYS).contains(&days) {
                        return Err(format!("graceDays must be between 0 and {MAX_GRACE_DAYS}"));
                    }
                    out.grace_days = days;
                }
                // updatedAt is server-stamped; a client echoing the
                // GET shape back must not fail, but its value is
                // ignored.
                "updatedAt" => {}
                other => return Err(format!("unknown field: {other}")),
            }
        }
        Ok(out)
    }
}

/// Stored tenant policy (`SystemSetting` key `mfa_policy`, JSON
/// text; mirrored into auth `organization.metadata.mfaPolicy`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TenantMfaPolicy {
    /// Per tenant role, index-aligned with [`TENANT_ROLES`].
    pub policy: [MfaPolicy; 6],
    /// Unix seconds of last write; `None` = never written.
    pub updated_at: Option<i64>,
}

impl Default for TenantMfaPolicy {
    fn default() -> Self {
        Self {
            policy: [MfaPolicy::Optional; 6],
            updated_at: None,
        }
    }
}

impl TenantMfaPolicy {
    /// Policy for a tenant role; unknown = `optional`.
    pub fn for_role(&self, role: &str) -> MfaPolicy {
        TENANT_ROLES
            .iter()
            .position(|r| *r == role)
            .map(|i| self.policy[i])
            .unwrap_or(MfaPolicy::Optional)
    }

    /// `{owner:…,admin:…,…}` map for the contract shapes.
    pub fn policy_json(&self) -> Value {
        let mut map = Map::new();
        for (i, role) in TENANT_ROLES.iter().enumerate() {
            map.insert(role.to_string(), json!(self.policy[i].as_str()));
        }
        Value::Object(map)
    }

    /// Stored JSON text shape: `{policy:{…},updatedAt}`. The
    /// mirror in auth carries the same shape.
    pub fn to_json(&self) -> Value {
        json!({ "policy": self.policy_json(), "updatedAt": self.updated_at })
    }

    /// Tolerant read (stored row / mirror). Accepts both the
    /// stored `{policy:{…}}` shape and a bare role map. Clamped
    /// roles are re-clamped on read so a hand-edited row can
    /// never force staff/customer.
    pub fn from_json(value: &Value) -> Self {
        let mut out = Self::default();
        let source = value.get("policy").unwrap_or(value);
        if let Some(map) = source.as_object() {
            for (i, role) in TENANT_ROLES.iter().enumerate() {
                if let Some(p) = map
                    .get(*role)
                    .and_then(Value::as_str)
                    .and_then(MfaPolicy::parse)
                {
                    out.policy[i] = clamp_tenant_role(role, p);
                }
            }
        }
        out.updated_at = value.get("updatedAt").and_then(Value::as_i64);
        out
    }

    /// Strict PUT merge over `self` (partial role map accepted).
    /// Staff/customer `required` is clamped to `optional` and
    /// reported in the returned list — never silently, never a
    /// hard reject of the whole write.
    pub fn merge_put(&self, body: &Value) -> Result<(Self, Vec<&'static str>), String> {
        let obj = body
            .as_object()
            .ok_or_else(|| "body must be an object".to_string())?;
        // Accept {policy:{…}} (contract) or a bare role map.
        let source = match obj.get("policy") {
            Some(p) => p
                .as_object()
                .ok_or_else(|| "policy must be an object".to_string())?,
            None => obj,
        };
        let mut out = self.clone();
        let mut clamped = Vec::new();
        for (role, raw) in source {
            if role == "updatedAt" || role == "platformForce" || role == "effective" {
                // Echoed GET shape fields are read-only; ignore
                // rather than fail the write.
                continue;
            }
            let idx = TENANT_ROLES
                .iter()
                .position(|r| r == role)
                .ok_or_else(|| format!("unknown tenant role: {role}"))?;
            let parsed = raw
                .as_str()
                .and_then(MfaPolicy::parse)
                .ok_or_else(|| format!("policy.{role} must be required, optional or disabled"))?;
            let effective = clamp_tenant_role(role, parsed);
            if effective != parsed {
                clamped.push(TENANT_ROLES[idx]);
            }
            out.policy[idx] = effective;
        }
        Ok((out, clamped))
    }
}

/// Staff/customer can never be `required` by tenant policy.
pub fn clamp_tenant_role(role: &str, policy: MfaPolicy) -> MfaPolicy {
    if policy == MfaPolicy::Required && TENANT_CLAMPED_ROLES.contains(&role) {
        MfaPolicy::Optional
    } else {
        policy
    }
}

/// Effective tenant policy for one role: platform force (owner/
/// admin, when not inherit) beats the tenant value both ways.
pub fn effective_tenant_policy(
    platform: &PlatformMfaPolicy,
    tenant: &TenantMfaPolicy,
    role: &str,
) -> MfaPolicy {
    match platform.force_for_tenant_role(role) {
        MfaForce::Forced(p) => p,
        MfaForce::Inherit => tenant.for_role(role),
    }
}

/// Effective platform policy for one role. The Boss kill switch
/// (`AUTH_SUPERADMIN_MFA_REQUIRED=false`, passed as
/// `superadmin_env_required=false`) forces SUPERADMIN to
/// `optional` regardless of the stored policy.
pub fn effective_platform_policy(
    platform: &PlatformMfaPolicy,
    role: &str,
    superadmin_env_required: bool,
) -> MfaPolicy {
    if role == "SUPERADMIN" && !superadmin_env_required {
        return MfaPolicy::Optional;
    }
    platform.for_platform_role(role)
}

/// Setup-prompt decision for `auth/me`:
/// - enrolled: never prompt;
/// - `required` + not enrolled: prompt (no skip);
/// - `optional` + not enrolled: prompt only when the context is
///   prompt-eligible (platform roles, tenant owner/admin);
///   staff/customer optional stays silent;
/// - `disabled`: never prompt;
/// - SUPERADMIN with the env kill switch off: never prompt
///   (Boss turned it off — `env_suppressed`).
pub fn setup_prompt(
    effective: MfaPolicy,
    enrolled: bool,
    prompt_eligible: bool,
    env_suppressed: bool,
) -> bool {
    if enrolled || env_suppressed {
        return false;
    }
    match effective {
        MfaPolicy::Required => true,
        MfaPolicy::Optional => prompt_eligible,
        MfaPolicy::Disabled => false,
    }
}

/// Required-not-enrolled gate: true when access beyond
/// me/enrolment must be refused. Grace runs from the explicit
/// policy write (`updatedAt`); `None` (never written, defaults
/// in force) NEVER blocks — prompt only, so no current operator
/// is locked out by an unwritten default. Impersonated
/// sessions are exempt.
pub fn gate_blocks(
    effective: MfaPolicy,
    enrolled: bool,
    updated_at: Option<i64>,
    grace_days: i64,
    now_unix: i64,
    impersonated: bool,
) -> bool {
    if impersonated || enrolled || effective != MfaPolicy::Required {
        return false;
    }
    match updated_at {
        None => false,
        Some(ts) => now_unix >= ts.saturating_add(grace_days.max(0).saturating_mul(86_400)),
    }
}

/// Disable decision across every held context: forbidden when
/// any context is `required`.
pub fn disable_forbidden(contexts: &[MfaPolicy]) -> bool {
    contexts.contains(&MfaPolicy::Required)
}

/// Enable decision across every held context: forbidden only
/// when there is at least one context and every context is
/// `disabled`. No contexts (plain customer with no tenant
/// resolved) may enrol.
pub fn enable_forbidden(contexts: &[MfaPolicy]) -> bool {
    !contexts.is_empty() && contexts.iter().all(|p| *p == MfaPolicy::Disabled)
}

/// Backend tenant role (`superadmin`/`admin`/…) to policy role
/// (`owner`/`admin`/…).
pub fn tenant_policy_role(backend_role: &str) -> Option<&'static str> {
    match backend_role {
        "superadmin" | "owner" => Some("owner"),
        "admin" => Some("admin"),
        "employee" => Some("employee"),
        "cashier" => Some("cashier"),
        "packing_assistant" => Some("packing_assistant"),
        "customer" => Some("customer"),
        _ => None,
    }
}

/// Parse the env kill switch exactly as auth/platform already
/// do: default true, only explicit `false` disables.
pub fn superadmin_env_required(raw: Option<&str>) -> bool {
    !matches!(
        raw.map(|v| v.trim().to_lowercase()).as_deref(),
        Some("false")
    )
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn defaults_match_contract() {
        let p = PlatformMfaPolicy::default();
        for role in PLATFORM_ROLES {
            assert_eq!(p.for_platform_role(role), MfaPolicy::Required, "{role}");
        }
        assert_eq!(p.tenant_force_owner, MfaForce::Inherit);
        assert_eq!(p.tenant_force_admin, MfaForce::Inherit);
        assert_eq!(p.grace_days, 7);
        let t = TenantMfaPolicy::default();
        for role in TENANT_ROLES {
            assert_eq!(t.for_role(role), MfaPolicy::Optional, "{role}");
        }
    }

    #[test]
    fn platform_force_beats_tenant_both_ways() {
        let mut platform = PlatformMfaPolicy::default();
        let mut tenant = TenantMfaPolicy::default();
        tenant.policy[0] = MfaPolicy::Required; // owner
        platform.tenant_force_owner = MfaForce::Forced(MfaPolicy::Disabled);
        assert_eq!(
            effective_tenant_policy(&platform, &tenant, "owner"),
            MfaPolicy::Disabled,
            "force disabled beats tenant required"
        );
        tenant.policy[0] = MfaPolicy::Disabled;
        platform.tenant_force_owner = MfaForce::Forced(MfaPolicy::Required);
        assert_eq!(
            effective_tenant_policy(&platform, &tenant, "owner"),
            MfaPolicy::Required,
            "force required beats tenant disabled"
        );
        platform.tenant_force_owner = MfaForce::Inherit;
        assert_eq!(
            effective_tenant_policy(&platform, &tenant, "owner"),
            MfaPolicy::Disabled,
            "inherit falls through to tenant"
        );
        // Force never applies to staff/customer.
        platform.tenant_force_admin = MfaForce::Forced(MfaPolicy::Required);
        assert_eq!(
            effective_tenant_policy(&platform, &tenant, "employee"),
            MfaPolicy::Optional
        );
    }

    #[test]
    fn env_kill_switch_only_superadmin() {
        let p = PlatformMfaPolicy::default();
        assert_eq!(
            effective_platform_policy(&p, "SUPERADMIN", false),
            MfaPolicy::Optional
        );
        assert_eq!(
            effective_platform_policy(&p, "SUPERADMIN", true),
            MfaPolicy::Required
        );
        assert_eq!(
            effective_platform_policy(&p, "BILLING", false),
            MfaPolicy::Required,
            "env switch does not relax other roles"
        );
        assert!(superadmin_env_required(None));
        assert!(!superadmin_env_required(Some(" false ")));
        assert!(superadmin_env_required(Some("no")));
    }

    #[test]
    fn prompt_matrix() {
        // required + not enrolled: prompt, eligible or not.
        assert!(setup_prompt(MfaPolicy::Required, false, false, false));
        assert!(setup_prompt(MfaPolicy::Required, false, true, false));
        // optional: only prompt-eligible contexts.
        assert!(setup_prompt(MfaPolicy::Optional, false, true, false));
        assert!(!setup_prompt(MfaPolicy::Optional, false, false, false));
        // disabled / enrolled / env-suppressed: never.
        assert!(!setup_prompt(MfaPolicy::Disabled, false, true, false));
        assert!(!setup_prompt(MfaPolicy::Required, true, true, false));
        assert!(!setup_prompt(MfaPolicy::Optional, false, true, true));
        assert!(!setup_prompt(MfaPolicy::Required, false, true, true));
    }

    #[test]
    fn gate_grace_and_exemptions() {
        let now = 1_700_000_000;
        // Within grace: allowed. At/after grace end: blocked.
        assert!(!gate_blocks(
            MfaPolicy::Required,
            false,
            Some(now),
            7,
            now,
            false
        ));
        assert!(!gate_blocks(
            MfaPolicy::Required,
            false,
            Some(now - 7 * 86_400 + 1),
            7,
            now,
            false
        ));
        assert!(gate_blocks(
            MfaPolicy::Required,
            false,
            Some(now - 7 * 86_400),
            7,
            now,
            false
        ));
        assert!(gate_blocks(
            MfaPolicy::Required,
            false,
            Some(now),
            0,
            now,
            false
        ));
        // Never-written default: prompt only, never hard-block
        // a current operator (no-lockout rule).
        assert!(!gate_blocks(
            MfaPolicy::Required,
            false,
            None,
            7,
            now,
            false
        ));
        // Enrolled / optional / disabled / impersonated: never.
        assert!(!gate_blocks(MfaPolicy::Required, true, None, 7, now, false));
        assert!(!gate_blocks(
            MfaPolicy::Optional,
            false,
            None,
            7,
            now,
            false
        ));
        assert!(!gate_blocks(
            MfaPolicy::Disabled,
            false,
            None,
            7,
            now,
            false
        ));
        assert!(!gate_blocks(MfaPolicy::Required, false, None, 7, now, true));
    }

    #[test]
    fn multi_context_disable_enable_matrix() {
        use MfaPolicy::{Disabled, Optional, Required};
        assert!(disable_forbidden(&[Optional, Required]));
        assert!(disable_forbidden(&[Required]));
        assert!(!disable_forbidden(&[Optional, Disabled]));
        assert!(!disable_forbidden(&[]));
        assert!(enable_forbidden(&[Disabled]));
        assert!(enable_forbidden(&[Disabled, Disabled]));
        assert!(!enable_forbidden(&[Disabled, Optional]));
        assert!(!enable_forbidden(&[Disabled, Required]));
        assert!(!enable_forbidden(&[]));
    }

    #[test]
    fn tenant_clamp_on_put_and_read() {
        let (next, clamped) = TenantMfaPolicy::default()
            .merge_put(&json!({"policy": {
                "owner": "required", "admin": "disabled",
                "employee": "required", "cashier": "required",
                "packing_assistant": "required", "customer": "required"
            }}))
            .unwrap();
        assert_eq!(next.for_role("owner"), MfaPolicy::Required);
        assert_eq!(next.for_role("admin"), MfaPolicy::Disabled);
        for role in TENANT_CLAMPED_ROLES {
            assert_eq!(next.for_role(role), MfaPolicy::Optional, "{role}");
        }
        assert_eq!(clamped.len(), 4);
        // Hand-edited stored row re-clamps on read.
        let read = TenantMfaPolicy::from_json(
            &json!({"policy": {"employee": "required"}, "updatedAt": 42}),
        );
        assert_eq!(read.for_role("employee"), MfaPolicy::Optional);
        assert_eq!(read.updated_at, Some(42));
        // Invalid values / unknown roles reject.
        assert!(
            TenantMfaPolicy::default()
                .merge_put(&json!({"policy": {"owner": "sometimes"}}))
                .is_err()
        );
        assert!(
            TenantMfaPolicy::default()
                .merge_put(&json!({"policy": {"root": "required"}}))
                .is_err()
        );
    }

    #[test]
    fn platform_patch_merge_and_validation() {
        let next = PlatformMfaPolicy::default()
            .merge_patch(&json!({
                "platform": {"BILLING": "optional"},
                "tenantForce": {"owner": "required", "admin": "inherit"},
                "graceDays": 14
            }))
            .unwrap();
        assert_eq!(next.for_platform_role("BILLING"), MfaPolicy::Optional);
        assert_eq!(next.for_platform_role("SUPERADMIN"), MfaPolicy::Required);
        assert_eq!(
            next.tenant_force_owner,
            MfaForce::Forced(MfaPolicy::Required)
        );
        assert_eq!(next.grace_days, 14);
        for bad in [
            json!({"platform": {"ROOT": "required"}}),
            json!({"platform": {"BILLING": "inherit"}}),
            json!({"tenantForce": {"employee": "required"}}),
            json!({"tenantForce": {"owner": "sometimes"}}),
            json!({"graceDays": -1}),
            json!({"graceDays": 366}),
            json!({"graceDays": 1.5}),
            json!({"surprise": true}),
        ] {
            assert!(
                PlatformMfaPolicy::default().merge_patch(&bad).is_err(),
                "{bad}"
            );
        }
        // Round-trip through stored JSON.
        let back = PlatformMfaPolicy::from_json(&next.to_json());
        assert_eq!(back.platform, next.platform);
        assert_eq!(back.grace_days, 14);
    }

    #[test]
    fn every_role_resolves() {
        let platform = PlatformMfaPolicy::default();
        let tenant = TenantMfaPolicy::default();
        for role in PLATFORM_ROLES {
            assert_eq!(
                effective_platform_policy(&platform, role, true),
                MfaPolicy::Required
            );
        }
        for role in TENANT_ROLES {
            assert_eq!(
                effective_tenant_policy(&platform, &tenant, role),
                MfaPolicy::Optional
            );
            assert_eq!(tenant_policy_role(role), Some(role));
        }
        assert_eq!(tenant_policy_role("superadmin"), Some("owner"));
        assert_eq!(tenant_policy_role("nope"), None);
    }
}
