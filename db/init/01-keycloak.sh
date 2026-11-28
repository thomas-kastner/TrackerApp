#!/bin/sh
# First start only: a separate database and user for Keycloak in the same PostgreSQL server
set -eu
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" -v kcpass="$KEYCLOAK_DB_PASSWORD" <<'EOSQL'
CREATE USER keycloak WITH PASSWORD :'kcpass';
CREATE DATABASE keycloak OWNER keycloak;
EOSQL
