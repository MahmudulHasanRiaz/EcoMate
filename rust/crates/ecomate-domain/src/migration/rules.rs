//! Migration lifecycle rules, ported 1:1 from Node main 69d487c:
//! migration-protocol.ts (link token, validity, chunk plan,
//! redirect map, checklist), migration-data.ts (chunk bitmap,
//! merge slug), tenant-migration.service.ts claim gates,
//! data-plane phase use. Hashing/package checks: package.rs.
//! Bundle/COPY/delta: data.rs.

use std::collections::{BTreeSet, HashMap, HashSet};

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use sha2::{Digest as _, Sha256};
use subtle::ConstantTimeEq as _;

use super::errors::MigrationError;
use super::model::{
    CHUNK_BYTES, ChunkPlanEntry, LINK_VALIDITY_HOURS, Phase, ReconnectItem, RedirectEntry,
};
use super::package::{decode_hex_32, sha256_hex};

// ---------------------------------------------------------------- validity

/// Node isValidValidityHours.
pub fn is_valid_validity_hours(value: u32) -> bool {
    LINK_VALIDITY_HOURS.contains(&value)
}

/// Expiry unix-seconds = now + hours (Node linkExpiresAt).
pub fn link_expires_at(now_unix: i64, hours: u32) -> Result<i64, MigrationError> {
    if !is_valid_validity_hours(hours) {
        return Err(MigrationError::InvalidValidityHours);
    }
    Ok(now_unix + i64::from(hours) * 3600)
}

/// Extending mid-transfer only ever moves expiry forward
/// (Node extendExpiry; note Node does NOT enforce the SPEC §8.2
/// 7-day total cap on main — ported as-is, flagged in coverage).
pub fn extend_expiry(current_unix: i64, now_unix: i64, hours: u32) -> Result<i64, MigrationError> {
    let candidate = link_expires_at(now_unix, hours)?;
    Ok(candidate.max(current_unix))
}

// ---------------------------------------------------------------- link token

/// sha256 hex of the link secret; only this is stored (Node
/// hashLinkSecret).
pub fn hash_link_secret(secret: &str) -> String {
    sha256_hex(secret.as_bytes())
}

/// Issue a token from caller-supplied CSPRNG entropy (domain is
/// pure: randomness is an IO-edge input). Node issueLinkToken:
/// `ecomig_` + base64url(32 bytes), no padding (43 chars).
/// Returns (token, secret_hash).
pub fn issue_link_token(entropy: &[u8; 32]) -> (String, String) {
    let token = format!("ecomig_{}", URL_SAFE_NO_PAD.encode(entropy));
    let hash = hash_link_secret(&token);
    (token, hash)
}

/// Node parseLinkToken: `^ecomig_[A-Za-z0-9_-]{43}$`.
pub fn parse_link_token(token: &str) -> Option<&str> {
    let rest = token.strip_prefix("ecomig_")?;
    if rest.len() == 43
        && rest
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        Some(token)
    } else {
        None
    }
}

/// Constant-time secret-vs-stored-hash check (Node
/// linkSecretMatches: compare sha256 bytes, length first).
pub fn link_secret_matches(secret: &str, stored_hash_hex: &str) -> bool {
    let computed = Sha256::digest(secret.as_bytes());
    let Some(stored) = decode_hex_32(stored_hash_hex) else {
        return false;
    };
    computed.ct_eq(&stored).into()
}

/// Link row state needed for the claim decision (service claim()).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LinkState {
    /// revokedAt set.
    pub revoked: bool,
    /// claimedAt set (single-use consumed).
    pub claimed: bool,
    /// expiresAt, unix seconds.
    pub expires_at_unix: i64,
}

/// Claim gate in Node order: revoked -> expired -> already used.
/// (Token parse + hash lookup happen before this; the atomic
/// `claimedAt IS NULL` UPDATE remains the race guard at IO edge.)
pub fn claim_decision(link: LinkState, now_unix: i64) -> Result<(), MigrationError> {
    if link.revoked {
        return Err(MigrationError::LinkRejected("Migration link is revoked"));
    }
    if link.expires_at_unix <= now_unix {
        return Err(MigrationError::LinkRejected("Migration link has expired"));
    }
    if link.claimed {
        return Err(MigrationError::LinkRejected(
            "Migration link was already used",
        ));
    }
    Ok(())
}

// ---------------------------------------------------------------- chunk plan

/// Deterministic chunk plan so either side can resume by index
/// (Node planChunks). total 0 -> empty plan.
pub fn plan_chunks(
    total_bytes: u64,
    chunk_bytes: u64,
) -> Result<Vec<ChunkPlanEntry>, MigrationError> {
    if chunk_bytes == 0 {
        return Err(MigrationError::InvalidChunkBytes);
    }
    let mut plan = Vec::new();
    let mut offset = 0u64;
    let mut index = 0u64;
    while offset < total_bytes {
        let bytes = chunk_bytes.min(total_bytes - offset);
        plan.push(ChunkPlanEntry {
            index,
            offset,
            bytes,
        });
        offset += bytes;
        index += 1;
    }
    Ok(plan)
}

/// Default-size chunk plan (Node default MIGRATION_CHUNK_BYTES).
pub fn plan_chunks_default(total_bytes: u64) -> Vec<ChunkPlanEntry> {
    // CHUNK_BYTES is a non-zero constant; plan cannot fail.
    plan_chunks(total_bytes, CHUNK_BYTES).unwrap_or_default()
}

/// Indexes still missing given received set (Node missingChunks).
pub fn missing_chunks(
    total_bytes: u64,
    received: &HashSet<u64>,
    chunk_bytes: u64,
) -> Result<Vec<ChunkPlanEntry>, MigrationError> {
    Ok(plan_chunks(total_bytes, chunk_bytes)?
        .into_iter()
        .filter(|c| !received.contains(&c.index))
        .collect())
}

/// Chunk count (Node chunkCount: total <= 0 -> 0).
pub fn chunk_count(total_bytes: u64, chunk_bytes: u64) -> u64 {
    if total_bytes == 0 || chunk_bytes == 0 {
        return 0;
    }
    total_bytes.div_ceil(chunk_bytes)
}

/// Missing chunk indexes only (Node missingChunkIndexes).
pub fn missing_chunk_indexes(
    total_bytes: u64,
    chunk_bytes: u64,
    received: &HashSet<u64>,
) -> Vec<u64> {
    (0..chunk_count(total_bytes, chunk_bytes))
        .filter(|i| !received.contains(i))
        .collect()
}

/// Upload-complete rule (Node uploadStatus): total > 0 and no
/// missing chunks.
pub fn upload_complete(total_bytes: u64, missing: &[u64]) -> bool {
    total_bytes > 0 && missing.is_empty()
}

/// Chunk index range check (Node packageChunk): integer index,
/// start < total. Returns (start, end_inclusive).
pub fn chunk_range(total_bytes: u64, index: u64) -> Option<(u64, u64)> {
    let start = index.checked_mul(CHUNK_BYTES)?;
    if start >= total_bytes {
        return None;
    }
    let end = (start + CHUNK_BYTES).min(total_bytes) - 1;
    Some((start, end))
}

// ---------------------------------------------------------------- redirects

fn normalize_path(p: &str) -> String {
    let with_slash = if p.starts_with('/') {
        p.to_string()
    } else {
        format!("/{p}")
    };
    if with_slash.len() > 1 && with_slash.ends_with('/') {
        with_slash[..with_slash.len() - 1].to_string()
    } else {
        with_slash
    }
}

/// SEO redirect map (Node buildRedirectMap): same-path dropped,
/// duplicates deduped, conflicts and 2-cycles rejected, output
/// sorted by `from` (Node localeCompare; byte order here —
/// identical for ASCII paths).
pub fn build_redirect_map(
    entries: &[(String, String)],
) -> Result<Vec<RedirectEntry>, MigrationError> {
    let mut seen: HashMap<String, String> = HashMap::new();
    let mut out: Vec<RedirectEntry> = Vec::new();
    for (raw_from, raw_to) in entries {
        let from = normalize_path(raw_from);
        let to = normalize_path(raw_to);
        if from == to {
            continue;
        }
        match seen.get(&from) {
            Some(prev) if *prev != to => {
                return Err(MigrationError::ConflictingRedirect {
                    from,
                    prev: prev.clone(),
                    to,
                });
            }
            Some(_) => continue,
            None => {
                seen.insert(from.clone(), to.clone());
                out.push(RedirectEntry {
                    from,
                    to,
                    status: 301,
                });
            }
        }
    }
    for r in &out {
        if seen.get(&r.to) == Some(&r.from) {
            return Err(MigrationError::RedirectLoop {
                from: r.from.clone(),
                to: r.to.clone(),
            });
        }
    }
    out.sort_by(|a, b| a.from.cmp(&b.from));
    Ok(out)
}

/// Default reconnect checklist, Node-exact keys/labels/reasons
/// (defaultReconnectChecklist).
pub fn default_reconnect_checklist() -> Vec<ReconnectItem> {
    let item = |key: &str, label: &str, reason: &str, required: bool| ReconnectItem {
        key: key.to_string(),
        label: label.to_string(),
        reason: reason.to_string(),
        required,
        done: false,
    };
    vec![
        item(
            "custom_domain_dns",
            "Custom domain DNS",
            "DNS records point at the old host until re-pointed.",
            true,
        ),
        item(
            "meta_pages",
            "Facebook Page / Instagram (Meta)",
            "OAuth grant is bound to the old app/host; reconnect via Embedded Signup.",
            true,
        ),
        item(
            "whatsapp",
            "WhatsApp number",
            "Number registration/webhook must be re-registered on the target.",
            true,
        ),
        item(
            "payment_webhooks",
            "Payment gateway webhooks",
            "Provider callback URLs still point at the source host.",
            true,
        ),
        item(
            "courier_webhooks",
            "Courier webhooks",
            "Courier status callbacks still point at the source host.",
            true,
        ),
        item(
            "smtp_dns",
            "SMTP SPF/DKIM",
            "Sending domain records must authorise the target sender.",
            true,
        ),
        item(
            "external_stores",
            "External stores (Woo/Shopify/custom)",
            "Store API tokens/webhooks are host-bound; reconnect each store.",
            true,
        ),
        item(
            "analytics_pixels",
            "Analytics / ad pixels",
            "Verify pixel + CAPI destination on the target domain.",
            false,
        ),
    ]
}

// ---------------------------------------------------------------- merge

/// Merge slug conflict: source slug gets -2, -3, … (Node
/// mergeSlug, SPEC §11.2). Full merge entity rules (customer
/// email/phone, staff email, order number M- prefix, coupon/SKU
/// target-wins, settings target-wins) are apply-leg SQL on Node
/// only as PK-conflict DO NOTHING today — see coverage doc.
pub fn merge_slug(slug: &str, taken: &BTreeSet<String>) -> String {
    if !taken.contains(slug) {
        return slug.to_string();
    }
    let mut n = 2u64;
    loop {
        let candidate = format!("{slug}-{n}");
        if !taken.contains(&candidate) {
            return candidate;
        }
        n += 1;
    }
}

/// Is this table excluded from migration packages?
pub fn is_excluded_table(name: &str) -> bool {
    super::model::EXCLUDE_TABLES.contains(&name)
}

// ---------------------------------------------------------------- phases

/// Allowed phase transitions, derived from Node writes on main:
/// create -> link_issued; claim -> claimed; revoke (only from
/// created/link_issued, service guard) -> revoked; export/import
/// -> full_copy; import snapshot leg -> verifying -> full_copy;
/// delta start/apply -> delta; cutover -> completed; import
/// success -> completed; failure -> failed; auto/manual
/// rollback -> rolled_back (manual also from completed).
/// Same-phase rewrites (progress updates) always allowed.
/// Node itself has no transition guard — this is the Rust
/// invariant the API layer enforces (409 MIG_E_SESSION_STATE).
pub fn can_transition(from: Phase, to: Phase) -> bool {
    use Phase::{
        Claimed, Completed, Created, Cutover, Delta, Expired, Failed, FullCopy, LinkIssued,
        Revoked, RolledBack, Verifying,
    };
    if from == to {
        return true;
    }
    match (from, to) {
        (Created, LinkIssued | Revoked | Expired | Failed) => true,
        (LinkIssued, Claimed | Revoked | Expired | FullCopy | Failed) => true,
        (Claimed, FullCopy | Delta | Verifying | Failed | Revoked) => true,
        (FullCopy, Verifying | Delta | Completed | Failed | RolledBack) => true,
        (Verifying, FullCopy | Completed | Failed | RolledBack) => true,
        (Delta, Cutover | Completed | Failed | RolledBack) => true,
        (Cutover, Completed | Delta | Failed | RolledBack) => true,
        // Manual rollback within snapshot retention.
        (Completed, RolledBack) => true,
        _ => false,
    }
}

/// Guarded transition (typed error with Node phase strings).
pub fn transition(from: Phase, to: Phase) -> Result<Phase, MigrationError> {
    if can_transition(from, to) {
        Ok(to)
    } else {
        Err(MigrationError::InvalidPhaseTransition {
            from: from.as_str(),
            to: to.as_str(),
        })
    }
}
