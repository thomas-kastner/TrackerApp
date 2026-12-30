# Keycloak with the TrackerApp realm import and setup script. "latest" = newest release at the time of the build;
# to stay on one version set KEYCLOAK_VERSION in .env.
ARG KEYCLOAK_VERSION=latest
FROM quay.io/keycloak/keycloak:${KEYCLOAK_VERSION}
COPY import /opt/keycloak/data/import
COPY setup.sh /setup.sh
