# sqlx offline cache

Compile-time checked queries (`query!`) commit their `.sqlx/` cache entries
here so CI builds with `SQLX_OFFLINE=true` and no live DB (PLAN section 1/10).
Regenerate with `cargo sqlx prepare --workspace` against a staging-schema DB.
Never hand-edit entries.
