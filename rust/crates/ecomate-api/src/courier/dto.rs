//! Courier DTO shapes (Node courier-manager/dto/*).

use serde::Deserialize;

/// PATCH /api/couriers/credentials/{courier}/enabled body
/// (UpdateCourierEnabledDto).
#[derive(Debug, Deserialize)]
pub(crate) struct UpdateCourierEnabledDto {
    /// Enabled flag.
    pub enabled: bool,
}
