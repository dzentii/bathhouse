#!/bin/sh
set -eu
umask 077
backup() {
  stamp=$(date -u +%Y%m%dT%H%M%S%NZ)
  mkdir -p /backups
  cd /backups
  for database in catalog booking payment identity; do
    pg_dump -h postgres -U postgres -Fc "$database" > "/backups/.banya-${database}-${stamp}.tmp"
    pg_restore --list "/backups/.banya-${database}-${stamp}.tmp" >/dev/null
    mv "/backups/.banya-${database}-${stamp}.tmp" "/backups/banya-${database}-${stamp}.dump"
  done
  # Publish a checkpoint only after all four archives pass the format check.
  sha256sum "banya-catalog-$stamp.dump" "banya-booking-$stamp.dump" "banya-payment-$stamp.dump" "banya-identity-$stamp.dump" > ".banya-$stamp.tmp"
  mv ".banya-$stamp.tmp" "banya-$stamp.sha256"
  find /backups -maxdepth 1 -type f \( -name 'banya-*.dump' -o -name 'banya-*.sha256' -o -name '.banya-*.tmp' \) -mtime +29 -delete
  printf 'Backup completed at %s\n' "$stamp"
}
if [ "${1:-}" = once ]; then backup; exit 0; fi
trap 'exit 0' TERM INT
while true; do backup; sleep 86400 & wait "$!"; done
