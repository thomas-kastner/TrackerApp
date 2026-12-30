#!/bin/sh
# Upgrades Keycloak when an Admin asks for it in TrackerApp. This container holds the Docker socket (full control of the
# machine), therefore it has no network and does exactly one thing: it looks for the file /updates/request. Nothing from
# that file is ever executed; it only starts the fixed steps below.
#   backup -> newest image -> restart -> setup script -> check; if a step after the restart fails: old image + backup
set -u
IMG="${KEYCLOAK_IMAGE:-trackerapp-keycloak}"
BASE="quay.io/keycloak/keycloak:${KEYCLOAK_VERSION:-latest}"
U=/updates
dc() { docker compose -p "$COMPOSE_PROJECT_NAME" --project-directory /project -f /project/docker-compose.yml --env-file /project/.env "$@"; }
label() { docker image inspect "$1" --format '{{index .Config.Labels "org.opencontainers.image.version"}}' 2>/dev/null | tr -cd '0-9.'; }
current() { id="$(dc ps -q keycloak 2>/dev/null | head -n 1)"; [ -n "$id" ] && label "$(docker inspect "$id" --format '{{.Image}}')"; }
write() { printf '%s' "$2" > "$U/$1.tmp" && mv "$U/$1.tmp" "$U/$1"; }
status() { # state step message
  write status.json "{\"run\":\"$RUN\",\"state\":\"$1\",\"step\":\"$2\",\"message\":\"$3\",\"from\":\"$FROM\",\"to\":\"$TO\",\"at\":$(date +%s)}"
  echo "$(date -Iseconds) $1 $2 $3 ($FROM -> $TO)"
}
check() { dc exec -T app node src/kccheck.js; }

rollback() {
  status running rollback "$1"
  docker tag "$IMG:previous" "$IMG:latest"
  dc stop keycloak
  # a new, empty database: the new version may have added tables the backup doesn't know
  if dc exec -T backup sh -ec "dropdb --force --if-exists keycloak; createdb -O keycloak keycloak; pg_restore -d keycloak /backups/keycloak_$TS.dump" \
     && dc up -d --no-build --no-deps --wait --wait-timeout 600 keycloak && check; then
    status rolledback "$1" ""
  else status failed rollback "$1"; fi
}

upgrade() {
  RUN="$(date +%s)"; FROM="$(current)"; TO=""
  status running backup ""
  TS="$(dc exec -T backup /bin/sh /backup.sh now | sed -n 's/.* backup \([0-9_-]*\) done.*/\1/p')"
  if [ -z "$TS" ]; then status failed backup ""; return; fi
  status running download ""
  docker tag "$(docker inspect "$(dc ps -q keycloak)" --format '{{.Image}}')" "$IMG:previous" || { status failed download ""; return; }
  if ! docker pull -q "$BASE" || ! dc build -q keycloak; then docker tag "$IMG:previous" "$IMG:latest"; status failed download ""; return; fi
  TO="$(label "$IMG:latest")"
  if [ "$TO" = "$FROM" ]; then docker tag "$IMG:previous" "$IMG:latest"; status done same ""; return; fi
  status running restart ""
  dc up -d --no-build --no-deps --wait --wait-timeout 900 keycloak || { rollback restart; return; }
  status running check ""
  NOTE=""; dc exec -T keycloak /bin/bash /setup.sh || NOTE="setup"
  check || { rollback check; return; }
  status done "" "$NOTE"
}

mkdir -p "$U"; chown 1000:1000 "$U"; rm -f "$U/request"
RUN=""; FROM=""; TO=""
if grep -q '"state":"running"' "$U/status.json" 2>/dev/null; then status failed interrupted ""; fi
n=0
while true; do
  if [ $((n % 12)) = 0 ]; then v="$(current)"; if [ -n "$v" ]; then write current "$v"; else n=-1; fi; fi   # also the sign of life for TrackerApp
  if [ -e "$U/request" ]; then rm -f "$U/request"; upgrade; n=-1; fi
  n=$((n + 1)); sleep 5
done
