#!/usr/bin/env bash
# Read-only checks. Run from the release's backend directory.
set -Eeuo pipefail
env_file=${1:?shared .env required}
release_file=${2:?release.env required}
dc=(docker compose --project-name banya-staging --env-file "$env_file" --env-file "$release_file" -f docker-compose.yml -f compose.production.yaml -f compose.staging.yaml)
for path in /healthz /api/v1/baths /openapi.yaml /swagger/; do
    "${dc[@]}" exec -T gateway wget -q -O /dev/null "http://127.0.0.1:8080$path"
done
"${dc[@]}" exec -T frontend wget -q -O /dev/null http://127.0.0.1:8080/admin/login
"${dc[@]}" exec -T gateway wget -q -O - http://127.0.0.1:8080/api/v1/baths | python3 -c 'import json,sys; assert json.load(sys.stdin), "Empty catalog response"'
domain=$(python3 - "$env_file" <<'PY'
import sys
for line in open(sys.argv[1]):
    if line.startswith('DOMAIN='):
        print(line.strip().split('=', 1)[1])
        break
PY
)
# Verify real HTTPS and Caddy routing; DNS must already point to this server.
for path in / /banya/1 /admin/today /admin/cashier /admin/shifts /admin/visits /admin/operations /admin/employees /admin/profile /admin/departments /admin/hall /admin/reports /admin/logs /admin/baths /admin/baths/new /admin/baths/1 /api/v1/baths /swagger/ /openapi.yaml; do
    curl --fail --silent --show-error --retry 12 --retry-all-errors --retry-delay 5 --retry-max-time 120 --max-time 10 "https://$domain$path" -o /dev/null
done
for path in /__missing_frontend_route__ /admin/__missing_frontend_route__ /internal/metrics /internal/identity /metrics /readyz; do
    code=$(curl --silent --show-error --max-time 10 --output /dev/null --write-out '%{http_code}' "https://$domain$path")
    if [[ "$code" != 404 ]]; then
        echo "Expected HTTP 404 for $path, got $code" >&2
        exit 1
    fi
done
for path in /api/v1/admin/me /api/v1/visitor/me; do
    code=$(curl --silent --show-error --max-time 10 --output /dev/null --write-out '%{http_code}' "https://$domain$path")
    if [[ "$code" != 401 ]]; then
        echo "Expected HTTP 401 for $path, got $code" >&2
        exit 1
    fi
done
echo 'HTTP API, frontend, Swagger and HTTPS checks passed'
