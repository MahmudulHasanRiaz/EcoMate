//! SQL port spec (no queries yet — honest skeleton): courier
//! accounts/credential-sets/channel-assignments/dispatch-logs/
//! webhook-attempts tenant-predicated + RLS GUC via with_tenant;
//! credential secrets encrypted, never selected in list reads,
//! reveal only via guarded leg; dispatch COD amount poisha exact
//! via domain collectable_poisha. Column shapes must be verified
//! against DDL at golden pass.
