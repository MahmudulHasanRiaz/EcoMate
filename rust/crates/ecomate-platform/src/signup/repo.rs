//! SQL port spec (platform DB, with_platform + audit sink):
//! SignupRequest rows; create/verify/resend are secret + exactly-once legs (password hash, token hash, mail, provisioning) — pinned, never approximated.
//! No SQL executed yet; shapes mirror Node DTOs at leg landing.
