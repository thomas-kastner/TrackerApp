#!/bin/sh
# Backup of the TrackerApp databases and attachment files into /backups (./backups on the host).
# Runs once a day at BACKUP_HOUR and keeps BACKUP_KEEP_DAYS days.
# One backup right now:  docker compose exec backup /bin/sh /backup.sh now
set -eu
KEEP="${BACKUP_KEEP_DAYS:-14}"
HOUR="$(printf '%02d' "${BACKUP_HOUR:-2}")"

run() {
  ts="$(date +%Y-%m-%d_%H%M)"
  pg_dump -Fc -d trackerapp -f "/backups/trackerapp_$ts.dump"
  pg_dump -Fc -d keycloak -f "/backups/keycloak_$ts.dump"
  tar -czf "/backups/files_$ts.tar.gz" -C /data files
  find /backups -maxdepth 1 \( -name 'trackerapp_*.dump' -o -name 'keycloak_*.dump' -o -name 'files_*.tar.gz' \) -mtime +"$KEEP" -delete
  echo "$(date -Iseconds) backup $ts done"
}

if [ "${1:-}" = "now" ]; then run; exit 0; fi

echo "backup service: daily at ${HOUR}:00, keeping ${KEEP} days"
while true; do
  if [ "$(date +%H)" = "$HOUR" ] && [ "$(cat /tmp/last 2>/dev/null || true)" != "$(date +%F)" ]; then
    if run; then date +%F > /tmp/last; fi
  fi
  sleep 300
done
