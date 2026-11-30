# Ramble Club

A standalone demo outdoor shop for testing brand OAuth and personalized prices. It has a synthetic catalog and four demo shoppers. There is no cart or checkout.

## Deploy to Render

See [the Render deployment guide](DEPLOY-RENDER.md) for the Blueprint, commands, and hosted broker setup.

## Run locally

Requires Docker with the Compose plugin. From this folder:

```sh
docker compose up --build -d
```

Open [Ramble Club](http://localhost:4180) and select **Sign in**. Wait for Keycloak's [discovery document](http://localhost:8180/realms/ramble-club/.well-known/openid-configuration) to load before trying the first sign-in.

| Shopper | Username | Password | Daybreak Pack (SKU-1001) |
| --- | --- | --- | --- |
| Gold member | alice | ramble-demo-local | $89.10 |
| Silver member | carol | ramble-demo-local | $94.05 |
| Nonmember | bob | ramble-demo-local | $99.00 (retail) |
| Account with no email | dave | ramble-demo-local | $99.00 (retail) |

The SQLite storefront sessions and the Keycloak Postgres data survive container restarts. The local setup is for a single storefront process; it binds both public ports to loopback. Sign out clears the storefront and Keycloak sessions. **Switch account** prompts for a shopper again.

To work on the shop without containers for the storefront, use Node.js 22.13 or newer, run `npm ci` and `npm run dev`. Anonymous browsing works with the storefront alone. For real sign-in, start the identity provider with `docker compose up -d keycloak`. It can be started independently of the storefront service.

## Personal accounts

The seeded QA realm has registration off, and Google is off unless explicitly configured. QA can use accounts provisioned in Keycloak. Returning shoppers can sign in with their email. **Your account** shows the signed-in shopper's name, email and membership. These details come from that shopper's verified Keycloak access token, not from the demo shopper list. Self-registered accounts start at Standard; the seeded demo shoppers keep their initial test tiers until an administrator changes them.

An existing Keycloak realm is not overwritten by Docker's startup import. To opt into self-registration, set `SELF_REGISTRATION_ENABLED=true` in the storefront environment and turn on **Ramble Club → Realm settings → Login → User registration** in Keycloak. Keep **Login with email** on. Restart the storefront. Keep duplicate emails disabled. For public QA with real email addresses, configure SMTP and require email verification. Remove the seeded accounts or replace their known demo passwords before exposing the realm publicly.

### Manage memberships

The admin page at `/admin` is disabled by default. Set `MEMBERSHIP_ADMIN_SUBJECTS` to the comma-separated Keycloak user IDs allowed to manage memberships, then restart the storefront. Find a user ID in **Keycloak → Ramble Club → Users → the user's details**. Use the user ID, not the email address. Never allowlist the shared demo accounts on a hosted site.

For local testing only, you can give the seeded Alice account admin access by running:

```sh
MEMBERSHIP_ADMIN_SUBJECTS=a11de000-0000-4000-8000-000000001001 docker compose up --build -d
```

Sign in and open **Manage memberships** under **Your account** (or go directly to `/admin`). Find a shopper by name, email or account ID, choose **Standard** (0%), **Silver** (5%) or **Gold** (10%), and select **Save tier**. A shopper appears after their first successful storefront sign-in or authorized brand API request. The change is stored in the storefront database and takes effect on the shopper's next storefront or pricing API request, even with an existing session. Standard shoppers get retail prices, in the storefront and from the member pricing endpoint.

### Enable Google sign-in

1. Create a Google OAuth client of type **Web application** in your QA Google Cloud project.
2. In Google, add `http://localhost:8180/realms/ramble-club/broker/google/endpoint` as an authorized redirect URI for local development. For a hosted realm, use the exact HTTPS redirect URI shown for the Google provider in Keycloak.
3. For the local realm, set `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` in your shell environment, then run `npm run auth:google:local`. For a hosted realm, enter the credentials in **Keycloak → Identity providers → Google**. Keep the secret out of the storefront and source control.
4. Use **Continue with Google** on the Keycloak sign-in page. The first sign-in creates a Keycloak account. Existing accounts with the same email use Keycloak's default account-linking verification rather than silently merging.

Keycloak remains the Ramble Club OAuth issuer regardless of the shopper's sign-in method. Register the Brandstore broker's callback on the Keycloak client, and register Keycloak's Google callback in Google Cloud. Google is only the upstream login provider; the pricing API still receives Keycloak tokens.

## Verify

```sh
npm ci
npm test
npm run test:keycloak
npm run test:keycloak -- --registration
npm run test:keycloak -- --refresh
```

The automated app tests exercise the real JWT verification code using a simulated OIDC provider. The separate Keycloak smoke test signs in as all three shoppers through the local login form. The optional registration check needs both self-registration settings enabled and creates two synthetic accounts. The optional refresh check waits for the storefront client's 60-second access token to expire. The broker-client check below uses the real Keycloak server and inspects the redirect and token exchanges; it does not start Brandstore.

## Integration handoff

- **Discovery:** `<idp-origin>/realms/ramble-club/.well-known/openid-configuration`.
- **Catalog:** `GET <storefront-origin>/feed.csv`. It contains 20 stable SKUs with retail prices only, in Brandstore's canonical product columns: `item_id`, `product_name`, `product_image` and `gallery_image_1` (both `/images/{sku}.svg`, the shop's own art), `sub_title`, `description`, `category`, `current_price`, `currency`, `discount_percentage` (always 0), `rating_value` and `rating_count` (synthetic, stable per SKU), `custom_badge_1_label`/`custom_badge_1_value`, and `purchase_link_1_retailer_name`, `purchase_link_1_purchase_link` (the shop home page, `/?item={sku}`) and `purchase_link_1_retailer_logo_url` (`/images/ramble-club-logo.svg`).
- **Current shopper:** `GET /api/v1/me` with a Keycloak access token for the pricing API and `loyalty.read`. Returns `{ "customer": { "id", "name", "email", "tier" } }` for the token subject.
- **Member pricing:** `GET /api/v1/realtime/member-prices?item_ids=SKU-1001,SKU-1002` or `POST` JSON `{"items":[{"item_id":"SKU-1001"}]}`. The API accepts up to 100 IDs and a Keycloak access token in `Authorization: Bearer <token>` or `X-Brand-Token`. Each item has `member_price` and `currency`; Standard shoppers get the retail price. It returns `invalid_token` (401) or `insufficient_scope` (403). Unknown SKUs are reported in `errors[]` with `error_id`; successful items retain `item_id`.
- **Lookups:** `GET /api/v1/customers/{customerId}/loyalty` returns the matching account's points and current tier. Use the string ID returned by `/me`; another customer's ID returns 403. `GET /api/v1/me/large` adds a 20 KiB `payload`; extract this field explicitly to test the broker's 16 KiB stored-context limit.
- **Fixtures:** Dave has no email claim. Carol's `customer_number` is the raw JSON number `9007199254740993`. Inspect raw JWT payloads or userinfo text to check it exactly. Normal account identity still uses the string `sub`.
- **Real-time mapping:** [Agent contract](keycloak/agent-contract.example.json) for a Brandstore Real Time Agent on the user's login. It fills `current_price` with the member price and `currency`, so bind both (the builder's Price component) and nothing else to the agent. Its `base_url` is the hosted storefront.
- **Register the contract:** create the Real Time Agent with no token in the Multi Source Wizard, then run `DATA_MCP_URL=<agent's MCP URL> AGENT_ACCESS_KEY=<agent's access key> BROKER_CALLBACK=<QA_BROKER_CALLBACK> RAMBLE_FIXTURE_PASSWORD=<fixture password> npm run contract:register`. It signs in as `alice` (`TEST_SHOPPER` to change) for the token the data MCP's verification call needs, never prints it, then submits and activates the contract. To test only the sign-in and pricing call, without the data MCP, run `npm run contract:register -- --check-only` (note the `--`). Redeploy the storefront first, so the hosted API returns `currency`.

### Brandstore builder values

Use the direct Keycloak endpoints for the baseline test. After enabling the QA simulator, use the proxy discovery document for failure scenarios.

| Setting | Local baseline |
| --- | --- |
| Discovery URL | `http://localhost:8180/realms/ramble-club/.well-known/openid-configuration` |
| Client ID and secret | `brandstore-broker` / `ramble-broker-local-only` (local placeholder) |
| Token endpoint client authentication | `client_secret_basic` or `client_secret_post` |
| Scopes | `openid profile email loyalty.read`; add `offline_access` only for the offline-token test |
| User ID claim / token type | `sub` / JWT |
| API base URL | `http://localhost:4180/api/v1` |
| Public PKCE variant | `brandstore-broker-public`, no secret, PKCE S256 required |

If the broker's discovery importer requires HTTPS, copy the authorization/token/userinfo URLs from the local discovery JSON into the local broker config directly. For hosted QA, use HTTPS origins, set real secrets, and register the exact per-app callback URIs on Keycloak and (for the proxy) in the storefront’s `/qa` callback editor. `QA_CLIENT_REDIRECTS` seeds the lists and approved broker origins. The seeded local realm uses narrow callback prefixes so throwaway broker app IDs work. Keycloak's startup import skips existing realms; update clients, scopes, timeouts, and fixtures explicitly on a persistent realm, or use a fresh disposable development realm. Realm SSO settings are seven days idle and 30 days maximum; the seeded broker clients use 60-second access tokens except `brandstore-broker-recovery`, which uses five minutes.

Run the baseline and proxy checks with a Node 22.13+ shell:

```sh
npm run test:broker -- --fixtures
npm run test:broker -- --proxy --fixtures
```

By default the smoke script uses a disposable callback on port 5020 and inspects it without following it. Override `BROKER_TEST_CALLBACK` with an exact registered callback for hosted tests, `BROKER_TEST_PASSWORD` with the fixture password, and `BROKER_TEST_SECRET` with the current confidential-client secret. Keep credentials in your shell environment, not source files. For the separate Brandstore end-to-end check, start `brandstore-auth-broker` with `npm start`, configure your app with the values above, and run the broker's Test login. The broker repository is not bundled here.

### OAuth failure simulator

Set `ADMIN_PASSWORD` in the storefront environment (at least 24 printable, non-space characters) and restart. Open `/qa` and enter that password. Without it, all proxy and QA routes are disabled. The password stays in the console's page memory while unlocked and is sent as a Bearer credential to the QA API. Membership administration at `/admin` still uses the separate Keycloak allowlist.

- Point the builder's discovery import at `<storefront-origin>/.well-known/openid-configuration`. This is a metadata mirror for builder import. Keycloak remains the issuer and signing authority; a generic OIDC relying party should discover from Keycloak's issuer URL instead.
- To check a separate refresh URL, set it explicitly to `<storefront-origin>/oauth/refresh`; normal code exchange and refresh are both supported by `/oauth/token`.
- The QA client picker uses the seeded clients by default. For hosted QA, set `QA_CLIENT_REDIRECTS` to a JSON object mapping real Keycloak client IDs to arrays of exact redirect URIs. This seeds persistent per-client callback lists. Add later exact callbacks in `/qa` and in Keycloak; no restart is needed for additional apps on an approved origin. Removing a URL in `/qa` only blocks proxy authorization. The storefront does not need Keycloak admin credentials at runtime.
- Use the **recovery** client for **Expire current tokens**. It refuses tokens issued at or before the cutoff (whole seconds). Use a token older than the broker's forced-refresh cooldown and allow the clock to advance one second before expecting a newly issued token to pass. To revoke a normal refresh session, sign the user out from Keycloak's Users → Sessions screen. Offline grants must be revoked separately; signed access tokens may remain usable until expiry or the simulated cutoff.
- Settings saved through the UI expire after the selected duration (default 60 minutes). API callers can send `durationMinutes` from 1 to 1440. Existing settings without a duration persist until reset. The expire-now cutoff is independent and persists until reset.
- `api_response` simulates malformed pricing responses: `wrong_type`, `duplicate_id`, `missing_id`, `extra_id`, `empty_data`, or `not_json`. Use the login tester’s contract checks to inspect the failure.
- Request-log writes are best effort and do not delay OAuth/API responses. A failed write drops that entry; queues are bounded to 1,000 pending entries. The request log shows only names, auth method, PKCE presence, outcome and applied switches. It never records parameter values, token fragments, codes, or credentials. Unattributed requests and discovery appear in the shared view. Required parameter rules are stored config, so only use synthetic values.
- QA API: send `Authorization: Bearer <ADMIN_PASSWORD>`. `GET /api/qa/clients` lists clients and switch options. For a selected `?client=...`, `GET/PUT/DELETE /api/qa/config` reads, replaces or resets settings, `GET/DELETE /api/qa/log` reads or clears the last 200 requests, and `POST /api/qa/expire` sets the access-token cutoff. `GET/PUT /api/qa/callbacks?client=...` reads/replaces the exact callback list with `{ "urls": [...] }`; reset does not remove callbacks. Required rules look like `{"name":"x-test-key","value":"fixture","where":"header","grants":["authorization_code","refresh_token"]}`. Authorize rules belong in the query.

The Compose file and demo admin credentials are local-only. See [Deploy on Render and Supabase](DEPLOY-RENDER.md) for hosted QA. The storefront uses SQLite locally through `SQLITE_PATH`. Set `STOREFRONT_DATABASE_URL` to use PostgreSQL in the `ramble_storefront` schema and `STOREFRONT_DATABASE_CA_FILE` to verify the PostgreSQL server's TLS certificate. The storefront also reads `PUBLIC_ORIGIN`, `OIDC_ISSUER`, optional `OIDC_BACKCHANNEL_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`, `OIDC_AUDIENCE`, `PORT`, and `BIND_HOST`.


### Login and contract tester

Open `/qa/login` with `ADMIN_PASSWORD`. Add `<storefront-origin>/qa/oauth/callback` to both **Valid Redirect URIs** and **Valid post logout redirect URIs** on every tested Keycloak client. Fresh realm imports include this URL; existing realms need a one-time manual update. Preserve existing app callbacks.

The tester performs a real authorization-code exchange with optional PKCE, direct Keycloak or proxy endpoints, Google or default sign-in, Basic/post/public client authentication, refresh and logout. It verifies the ID-token nonce, issuer, audience and signature, access-token identity, userinfo, customer ownership, loyalty, and member prices. The pricing checks cover HTTP status, JSON types, no-store, timing, exact ID matching, unknown products and membership discounts. **Show contract JSON** emits the current storefront’s user-token contract.

Credentials stay in a browser-bound server-side run for at most 30 minutes; the page displays only selected profile and result fields. Clear the run or lock the page when finished. To test different people, sign out of the test session between logins and verify each profile. Fresh sign-in can reauthenticate the existing Keycloak account rather than offer a different username. To test Google, first configure the Keycloak Google identity provider. To check session logout, repeat with **Allow existing SSO** after the logout callback. Run Brandstore’s own Test login separately for broker end-to-end coverage.

The automated suite includes state/replay protection, browser binding, refresh identity continuity, malformed token and pricing responses, persistent callback lists, and cross-tab account revalidation. Create the `ramble_storefront` schema in an isolated test database, set `RAMBLE_TEST_POSTGRES_URL`, and run `npm test -- --test-concurrency=1` to include PostgreSQL persistence checks without concurrent schema initialization. These checks do not replace live Google or Brandstore testing.
