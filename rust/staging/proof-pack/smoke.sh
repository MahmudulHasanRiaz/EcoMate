#!/usr/bin/env bash
# EcoMate Rust staging smoke — STAGING ONLY. Run after replace deploy.
# Known from docs: auth staging = auth.staging.em.commercians.com
# (AUTH-DESIGN.md). UNKNOWN in docs (set before run, do not guess):
#   TENANT_BASE  e.g. https://<staging tenant-api host>   (port 4000 svc)
#   SAAS_BASE    e.g. https://<staging saas-api host>     (port 4100 svc)
#   TENANT_HOST  Host header of a real staging tenant (registry-resolved)
# Optional: AUTH_BASE (default below), STAFF_COOKIE (session cookie),
#           EVIDENCE_DIR (default ./evidence-<ts>)
set -u
AUTH_BASE="${AUTH_BASE:-https://auth.staging.em.commercians.com}"
: "${TENANT_BASE:?set TENANT_BASE (staging tenant-api base URL)}"
: "${SAAS_BASE:?set SAAS_BASE (staging saas-api base URL)}"
: "${TENANT_HOST:?set TENANT_HOST (staging tenant hostname)}"
# Refuse production-looking targets.
case "$TENANT_BASE$SAAS_BASE$AUTH_BASE" in
  *://auth.em.commercians.com*|*://em.commercians.com*|*://saas.em.commercians.com*)
    echo "REFUSING: production host in target"; exit 2;;
esac
OUT="${EVIDENCE_DIR:-./evidence-$(date +%Y%m%d-%H%M%S)}"; mkdir -p "$OUT"
pass=0; fail=0
# check <name> <expected-codes-csv> <curl args...>
check() {
  local name="$1" want="$2"; shift 2
  local code
  code=$(curl -sk -o "$OUT/$name.body" -w '%{http_code}' --max-time 15 "$@")
  echo "$name -> $code (want $want)" | tee -a "$OUT/summary.txt"
  case ",$want," in *",$code,"*) pass=$((pass+1));; *) fail=$((fail+1));; esac
}
# Health: tenant/saas /api/health(+live/ready), auth /health (PLAN/inventory)
check tenant-health      200 "$TENANT_BASE/api/health"
check tenant-health-live 200 "$TENANT_BASE/api/health/live"
check tenant-health-ready 200 "$TENANT_BASE/api/health/ready"
check saas-health        200 "$SAAS_BASE/api/health"
check saas-health-live   200 "$SAAS_BASE/api/health/live"
check saas-health-ready  200 "$SAAS_BASE/api/health/ready"
check auth-health        200 "$AUTH_BASE/health"
# Public storefront read via tenant Host (registry resolution proof)
check public-products    200 -H "Host: $TENANT_HOST" "$TENANT_BASE/api/products?perPage=5"
# Unknown host must not resolve to a tenant (plan: 403; record actual)
check unknown-host       403,404 -H "Host: nope-proof.invalid" "$TENANT_BASE/api/products?perPage=5"
# No session -> 401 on staff route
check no-session-orders  401 -H "Host: $TENANT_HOST" "$TENANT_BASE/api/orders?perPage=5"
# Auth get-session without cookie -> 200 null-session or 401 (record actual;
# golden corpus auth.get-session-none pins the Node shape — diff there)
check auth-get-session-none 200,401 "$AUTH_BASE/api/better-auth/get-session"
# Optional authenticated read
if [ -n "${STAFF_COOKIE:-}" ]; then
  check staff-orders     200 -H "Host: $TENANT_HOST" -H "Cookie: $STAFF_COOKIE" \
        "$TENANT_BASE/api/orders?perPage=5"
  check auth-get-session 200 -H "Cookie: $STAFF_COOKIE" \
        "$AUTH_BASE/api/better-auth/get-session"
fi
echo "PASS=$pass FAIL=$fail evidence=$OUT" | tee -a "$OUT/summary.txt"
[ "$fail" -eq 0 ]
