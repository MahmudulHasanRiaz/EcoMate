//! Pricing pure rules (Node pricing services, main 69d487c):
//! commercial-config + rate-card lifecycles with exact messages.

/// Commercial-config status (Node CommercialConfigService).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConfigStatus {
    Draft,
    Scheduled,
    Active,
    Cancelled,
    Rejected,
    Superseded,
}

impl ConfigStatus {
    /// Parse Node status string.
    pub fn parse(s: &str) -> Option<Self> {
        Some(match s {
            "DRAFT" => Self::Draft,
            "SCHEDULED" => Self::Scheduled,
            "ACTIVE" => Self::Active,
            "CANCELLED" => Self::Cancelled,
            "REJECTED" => Self::Rejected,
            "SUPERSEDED" => Self::Superseded,
            _ => return None,
        })
    }
    /// Node status string.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Draft => "DRAFT",
            Self::Scheduled => "SCHEDULED",
            Self::Active => "ACTIVE",
            Self::Cancelled => "CANCELLED",
            Self::Rejected => "REJECTED",
            Self::Superseded => "SUPERSEDED",
        }
    }
}

/// Config action gate; error message is Node-exact.
pub fn config_action_allowed(action: &str, status: ConfigStatus) -> Result<(), String> {
    let s = status.as_str();
    match action {
        "approve" if status != ConfigStatus::Draft => Err(format!(
            "Only a DRAFT config can be approved (current: {s})"
        )),
        "activate" if status != ConfigStatus::Scheduled => Err(format!(
            "Only a SCHEDULED config can be activated (current: {s})"
        )),
        "cancel" if !matches!(status, ConfigStatus::Draft | ConfigStatus::Scheduled) => Err(
            format!("Only a DRAFT or SCHEDULED config can be cancelled (current: {s})"),
        ),
        "reject" if status != ConfigStatus::Draft => Err(format!(
            "Only a DRAFT config can be rejected (current: {s})"
        )),
        "preview" if !matches!(status, ConfigStatus::Draft | ConfigStatus::Scheduled) => Err(
            format!("Only a DRAFT or SCHEDULED config can be previewed (current: {s})"),
        ),
        _ => Ok(()),
    }
}

/// Rate-card publish guard (two-person rule, Node RateCardService).
/// Returns (http_status, message) on refusal.
pub fn rate_card_publish_guard(
    status: &str,
    maker_id: Option<&str>,
    actor_id: &str,
) -> Result<(), (u16, String)> {
    if status != "DRAFT" {
        return Err((
            400,
            format!("only a DRAFT rate card can be published (is {status})"),
        ));
    }
    match maker_id {
        None => Err((
            403,
            "rate card has no recorded maker — the two-person publish rule cannot be verified"
                .to_string(),
        )),
        Some(m) if m == actor_id => Err((
            403,
            "the maker cannot publish their own rate card — a different superadmin must approve it"
                .to_string(),
        )),
        Some(_) => Ok(()),
    }
}

/// `includeInactive` query parse (Node: only literal 'true').
pub fn include_inactive(raw: Option<&str>) -> bool {
    raw == Some("true")
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn config_lifecycle_gates() {
        assert!(config_action_allowed("approve", ConfigStatus::Draft).is_ok());
        assert_eq!(
            config_action_allowed("approve", ConfigStatus::Active).unwrap_err(),
            "Only a DRAFT config can be approved (current: ACTIVE)"
        );
        assert!(config_action_allowed("cancel", ConfigStatus::Scheduled).is_ok());
        assert!(config_action_allowed("activate", ConfigStatus::Draft).is_err());
    }

    #[test]
    fn rate_card_two_person_rule() {
        assert!(rate_card_publish_guard("DRAFT", Some("a"), "b").is_ok());
        assert_eq!(
            rate_card_publish_guard("DRAFT", Some("a"), "a")
                .unwrap_err()
                .0,
            403
        );
        assert_eq!(
            rate_card_publish_guard("ACTIVE", Some("a"), "b")
                .unwrap_err()
                .0,
            400
        );
        assert!(rate_card_publish_guard("DRAFT", None, "b").is_err());
    }

    #[test]
    fn include_inactive_literal() {
        assert!(include_inactive(Some("true")));
        assert!(!include_inactive(Some("1")));
        assert!(!include_inactive(None));
    }
}
