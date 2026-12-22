//! SQL port spec (platform DB, with_platform + audit sink):
//! Lead rows + claim lock columns (claimedById/claimedAt/claimExpiresAt, 90s TTL, conditional UPDATE never read-then-write); AdDispatch rows.
//! No SQL executed yet; shapes mirror Node DTOs at leg landing.
