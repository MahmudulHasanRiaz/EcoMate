# Wave 22 platform tenants+internal (2026-12-22)
49/49 unconditional 501 mounts implemented: tenants 25/25, internal 24/24.
Gate: fmt 0, clippy -j1 -p ecomate-platform --all-targets -D warnings 0,
tests 84 passed. Parity tick 0 (no live DB/golden proof).
Conditional named 501 legs (fail before writes): tenants create-with-
ownerPassword provisioning, provisioning re-run, repair-owner execution,
change-plan metered close-out, export encryption when key configured;
internal enc:v1: secret decryption (cipher seam), mail/SMS provider
transport when configured, TOPUP coupon credit legs. Redis rate-limit
seam absent (in-process fallback). Best-effort Node legs logged:
status mail, starter grants.
Integration: copy crates/ecomate-platform/src/{tenants,internal}/ only.
