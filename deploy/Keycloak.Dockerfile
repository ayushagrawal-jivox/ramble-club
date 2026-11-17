FROM node:22-bookworm-slim AS realm
WORKDIR /src
COPY keycloak/realm.json keycloak/realm.json
COPY deploy/hosted-realm.mjs deploy/hosted-realm.mjs
RUN node deploy/hosted-realm.mjs > /tmp/ramble-club-realm.json

FROM quay.io/keycloak/keycloak:26.8.2 AS build
ENV KC_DB=postgres KC_HEALTH_ENABLED=true KC_HTTP_MANAGEMENT_HEALTH_ENABLED=false
RUN /opt/keycloak/bin/kc.sh build

FROM quay.io/keycloak/keycloak:26.8.2
COPY --from=build /opt/keycloak/ /opt/keycloak/
COPY --from=realm --chown=1000:0 /tmp/ramble-club-realm.json /opt/keycloak/data/import/ramble-club-realm.json
COPY --chown=1000:0 deploy/supabase-ca.crt /opt/keycloak/conf/supabase-ca.crt
ENV KC_DB=postgres KC_HEALTH_ENABLED=true KC_HTTP_MANAGEMENT_HEALTH_ENABLED=false KC_HTTP_ENABLED=true
CMD ["start", "--optimized", "--import-realm"]
