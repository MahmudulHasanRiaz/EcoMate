//! SQL port spec (no SQL executed yet): PosSession open/close
//! (cross-tenant id locks nothing -> 404, PAID-total SUM
//! ::text), POS order insert (always PAID, exact payments),
//! stock deduct, transfer requests. tenant_id + RLS GUC.
