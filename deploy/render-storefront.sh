#!/bin/sh
set -eu

# Explicitly use each service's canonical HTTPS origin for cookies and token validation.
check_https() {
  node --input-type=module -e '
    const raw = process.argv[1];
    const url = new URL(raw);
    if (url.protocol !== "https:" || url.origin !== raw || url.hostname === "localhost")
      throw new Error("Expected a public HTTPS origin without a path or trailing slash");
  ' "$1"
}
check_https "${PUBLIC_ORIGIN:?Set PUBLIC_ORIGIN to the storefront HTTPS origin}"
check_https "${RAMBLE_AUTH_ORIGIN:?Set RAMBLE_AUTH_ORIGIN to the Keycloak HTTPS origin}"
export OIDC_ISSUER="$RAMBLE_AUTH_ORIGIN/realms/ramble-club"
export BIND_HOST=0.0.0.0
: "${STOREFRONT_DATABASE_URL:?Set STOREFRONT_DATABASE_URL to the Supabase session pooler URL}"
export STOREFRONT_DATABASE_CA_FILE=deploy/supabase-ca.crt
if [ ! -r "$STOREFRONT_DATABASE_CA_FILE" ]; then
  echo "Place the Supabase database CA certificate at $STOREFRONT_DATABASE_CA_FILE" >&2
  exit 1
fi
umask 077
if [ -n "${ADMIN_PASSWORD:-}" ]; then
  QA_CLIENT_REDIRECTS="$(node --input-type=module -e '
    import { readFileSync } from "node:fs";
    const raw = process.env.QA_BROKER_CALLBACK;
    const url = new URL(raw);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash
        || raw !== url.href || !/^\/oauth\/callback\/[A-Za-z0-9_-]+$/.test(url.pathname))
      throw new Error("Set QA_BROKER_CALLBACK to one exact HTTPS broker callback");
    const { clients } = JSON.parse(readFileSync("keycloak/realm.json", "utf8"));
    console.log(JSON.stringify(Object.fromEntries(clients.filter(c => c.clientId.startsWith("brandstore-broker"))
      .map(c => [c.clientId, [raw]]))));
  ')"
  export QA_CLIENT_REDIRECTS
fi
exec node --disable-warning=ExperimentalWarning src/server.mjs
