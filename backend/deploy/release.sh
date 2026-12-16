#!/usr/bin/env bash
# Called by GitHub Actions after uploading a release to /opt/banya/releases/<sha>.
set -Eeuo pipefail
umask 077
sha=${1:?expected full commit SHA}
prefix=${2:?expected ghcr.io/owner/repository}
[[ $sha =~ ^[0-9a-f]{40}$ ]] || { echo 'Invalid SHA' >&2; exit 1; }
[[ $prefix =~ ^ghcr\.io/[a-z0-9._/-]+$ ]] || { echo 'Invalid registry prefix' >&2; exit 1; }
root=/opt/banya
release="$root/releases/$sha"
cd "$release/backend"
exec 9>"$root/deploy.lock"
flock -n 9 || { echo 'Another deployment is running' >&2; exit 1; }
[[ -f "$root/shared/.env" ]] || { echo 'Create shared/.env first' >&2; exit 1; }
chmod 600 "$root/shared/.env"
printf 'IMAGE_PREFIX=%s\nIMAGE_TAG=%s\nBACKUP_DIR=%s/backups\nDEPLOY_UID=%s\nDEPLOY_GID=%s\n' "$prefix" "$sha" "$root" "$(id -u)" "$(id -g)" > "$release/release.env"
dc=(docker compose --project-name banya-staging --env-file "$root/shared/.env" --env-file "$release/release.env" -f docker-compose.yml -f compose.production.yaml -f compose.staging.yaml)
python3 - "$root/shared/.env" "$prefix" "$sha" "${dc[@]}" <<'PY'
import json
import subprocess
import sys
from urllib.parse import urlsplit
values = dict(line.split('=', 1) for line in open(sys.argv[1]).read().splitlines() if '=' in line and not line.startswith('#'))
domain = values.get('DOMAIN', '')
origin = 'https://' + domain
if not domain or urlsplit(origin).hostname != domain or values.get('APP_ENV') != 'production' or values.get('COOKIE_SECURE') != 'true' or values.get('PUBLIC_URL') != origin or values.get('ALLOWED_ORIGIN') != origin:
    raise SystemExit('Require DOMAIN, APP_ENV=production, COOKIE_SECURE=true and matching HTTPS origins')

# Compose also reads exported shell variables. Validate the effective services
# before pulling images or freezing writers. Keep resolved secrets in memory.
result = subprocess.run([*sys.argv[4:], 'config', '--format', 'json'], capture_output=True)
if result.returncode:
    raise SystemExit('Compose validation failed. Check the release configuration.')
services = json.loads(result.stdout)['services']
internal = set()
for name in ('catalog', 'booking', 'payment', 'identity'):
    service = services[name]
    env = service['environment']
    if service['image'] != f'{sys.argv[2]}/{name}:{sys.argv[3]}':
        raise SystemExit('Unexpected backend image for ' + name)
    migrator = services['migrate-' + name]
    if migrator['image'] != service['image']:
        raise SystemExit('Mismatched migration image for ' + name)
    if name in ('catalog', 'booking') and migrator['environment'].get('MIGRATION_DATA') != 'demo':
        raise SystemExit('Unexpected staging migration data mode for ' + name)
    if name in ('identity','payment') and env.get('BANYA_DEPLOYMENT') != 'staging':
        raise SystemExit('Unexpected deployment target for ' + name)
    if name == 'identity' and (len(env.get('ADMIN_PASSWORD','').encode()) not in range(12,73)
                               or migrator['environment'].get('ADMIN_PASSWORD')):
        raise SystemExit('Invalid staging administrator configuration')
    if (env.get('APP_ENV') != 'production' or env.get('COOKIE_SECURE') != 'true'
            or env.get('PUBLIC_URL') != origin or env.get('ALLOWED_ORIGIN') != origin
            or env.get('VISITOR_TEST_INBOX')):
        raise SystemExit('Unsafe effective runtime settings for ' + name)
    internal.add(env.get('INTERNAL_API_KEY', ''))
booking = services['booking']['environment']
keys = internal | {booking.get('ORDER_TOKEN_KEY', ''), booking.get('TICKET_TOKEN_KEY', '')}
if len(internal) != 1 or len(keys) != 3 or any(len(k.strip()) < 32 for k in keys):
    raise SystemExit('Invalid or overlapping service and booking keys')
PY
# Pull before downtime, never build on the server. No changes if the registry is unavailable.
"${dc[@]}" pull
available=$(df -Pk "$root" | awk 'NR==2 {print $4}')
(( available >= 5 * 1024 * 1024 )) || { echo 'Need at least 5 GiB free after pulling images' >&2; exit 1; }
previous=''
if [[ -L $root/current ]]; then
    previous=$(readlink -e "$root/current")
    [[ -f $previous/release.env ]] || { echo 'Invalid current release' >&2; exit 1; }
elif [[ -e $root/current ]]; then
    echo 'current must be a release symlink' >&2
    exit 1
fi
phase=prepare
recover() {
    code=$?
    trap - ERR
    if [[ $phase == checkpoint && -n $previous && -f $previous/release.env ]]; then
        # No migration has started: it is safe to restore the previously running binaries.
        (cd "$previous/backend" && docker compose --project-name banya-staging --env-file "$root/shared/.env" --env-file "$previous/release.env" -f docker-compose.yml -f compose.production.yaml -f compose.staging.yaml up -d --no-build --no-deps --wait identity catalog booking payment gateway frontend caddy) || true
    elif [[ $phase == migration || $phase == start ]]; then
        "${dc[@]}" stop caddy gateway catalog booking payment identity || true
        echo 'Deployment failed after migration began. Public traffic stopped. Inspect migrations and backups; no automatic schema rollback.' >&2
    fi
    exit "$code"
}
trap recover ERR
if [[ -n $previous && -f $previous/release.env ]]; then
    phase=checkpoint
    # Freeze all writers, including outbox consumers, for a consistent four-database checkpoint.
    "${dc[@]}" stop caddy gateway catalog booking payment identity
    "${dc[@]}" --profile ops run --rm --no-deps backup once
fi
phase=migration
"${dc[@]}" up -d --no-build --wait --wait-timeout 240 postgres redis kafka
"${dc[@]}" run --rm --no-deps kafka-init
for service in catalog booking payment identity; do
    "${dc[@]}" run --rm --no-deps "migrate-$service"
done
phase=start
# Dependencies have already been checked/migrated explicitly, do not rerun one-shot jobs.
"${dc[@]}" up -d --no-build --no-deps --wait --wait-timeout 180 identity catalog booking payment frontend swagger gateway caddy
bash deploy/smoke.sh "$root/shared/.env" "$release/release.env"
# Seal the files, runtime images and migration set only after successful checks.
python3 - "$release" <<'GUARD'
from pathlib import Path
import sys
from deploy.rollback import Release
try:
    Release(Path(sys.argv[1])).record()
except Exception:
    sys.exit('Could not verify or record the deployed images and database versions')
GUARD
if [[ -n $previous && $previous != "$release" ]]; then
    ln -sfn "$previous" "$root/previous"
fi
ln -sfn "$release" "$root/current"
phase=complete
echo "Deployment healthy: $sha"
