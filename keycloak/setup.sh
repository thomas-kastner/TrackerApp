#!/bin/bash
# Brings an existing Keycloak realm up to date (new installations get all of this from the realm import):
# mails through TrackerApp, confirmed mail addresses, and the rights TrackerApp needs for Settings → Users.
# Run once:  docker compose exec keycloak /bin/bash /setup.sh      (can be repeated)
# Other admin account than in .env:  docker compose exec -e KC_ADMIN=name -e KC_CLI_PASSWORD=... keycloak /bin/bash /setup.sh
set -eu
CFG="$(mktemp)"; trap 'rm -f "$CFG"' EXIT
kc() { /opt/keycloak/bin/kcadm.sh "$@" --config "$CFG"; }
export KC_CLI_PASSWORD="${KC_CLI_PASSWORD:-$KC_BOOTSTRAP_ADMIN_PASSWORD}"
kc config credentials --server http://localhost:8080/kc --realm master --user "${KC_ADMIN:-$KC_BOOTSTRAP_ADMIN_USERNAME}"
ID="$(kc get clients -r trackerapp -q clientId=trackerapp --fields id --format csv --noquotes)"
kc update "clients/$ID" -r trackerapp -s serviceAccountsEnabled=true
# Keycloak 26.8 and later accept admin API calls only with this client scope
SCOPE="$(kc get client-scopes -r trackerapp --fields id,name --format csv --noquotes | tr -d '\r' | sed -n 's/,kc-admin-api$//p')"
if [ -n "$SCOPE" ]; then kc update "clients/$ID/optional-client-scopes/$SCOPE" -r trackerapp -b '{}'; fi
kc add-roles -r trackerapp --uusername service-account-trackerapp --cclientid realm-management --rolename manage-users --rolename view-users
kc update realms/trackerapp -f - <<JSON
{"verifyEmail": true, "resetPasswordAllowed": true, "actionTokenGeneratedByUserLifespan": 3600,
 "smtpServer": {"host": "app", "port": "2525", "from": "noreply@trackerapp.local", "fromDisplayName": "TrackerApp",
  "ssl": "false", "starttls": "false", "auth": "true", "user": "keycloak", "password": "$TRACKERAPP_CLIENT_SECRET"}}
JSON
echo "Keycloak is set up."
