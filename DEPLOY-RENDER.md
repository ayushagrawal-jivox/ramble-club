# Deploy Ramble Club on Render and Supabase

The Blueprint creates two Singapore **Free** web services. The storefront and Keycloak share one Supabase Postgres project in separate schemas. Keycloak handles OAuth and owns the realm, users, and clients. The storefront stores login state, sessions, memberships, QA switches, and request logs in Postgres, so they survive Render spin-downs and redeploys.

Both Render services share **750 running instance hours per workspace per month** and spin down after 15 minutes idle. Render suspends Free web services until the next month if you use the hours. Keycloak uses a small JVM heap for the 512 MB Free instance. Check its Render logs if the deploy fails or is restarted. Supabase Free projects can pause after a week of low activity and retain their data when paused. Use this deployment for synthetic QA. [Render Free limits](https://render.com/docs/free) · [Supabase project pausing](https://supabase.com/docs/guides/platform/free-project-pausing)

Watch the included hours, bandwidth, and build minutes under **Render → Billing → Monthly Included Usage**. Render can charge bandwidth and build overages if you add a payment method. [Render billing FAQ](https://render.com/docs/faq#all-of-my-services-run-on-free-instances-can-i-still-be-billed)

## 1. Prepare Supabase and the repository

Create a dedicated **Free** Supabase project for Ramble Club. Use a strong database password and choose a region close to the Singapore Render services. In the Supabase **SQL Editor**, run:

```sql
CREATE SCHEMA IF NOT EXISTS ramble_storefront;
CREATE SCHEMA IF NOT EXISTS ramble_keycloak;
```

The applications create their tables when they start. Keep both schemas out of the Supabase Data API's exposed schemas.

In Supabase, click **Connect → Session pooler** and save the URI and connection parameters for step 2. Use the pooler host shown for your project, port **5432**, database **postgres**, and user **postgres.<project-ref>**. Download the database CA certificate in **Database Settings → SSL Configuration**. Both services use that public certificate to verify the Postgres connection. [Supabase connection modes](https://supabase.com/docs/guides/database/connecting-to-postgres#shared-pooler-session-mode) · [Supabase SSL setup](https://supabase.com/docs/guides/platform/ssl-enforcement)

Unzip the updated source into an empty directory. Copy the downloaded CA certificate into the project and verify it is readable as PEM, then push the source to your private Git repository:

```sh
unzip ramble-club-source.zip
cd ramble-club
cp /path/to/downloaded-supabase-ca.crt deploy/supabase-ca.crt
openssl x509 -in deploy/supabase-ca.crt -noout -subject
npm ci
npm test

git init -b main
git add .
git commit -m "Deploy Ramble Club on Render with Supabase"
git remote add origin https://github.com/YOUR-ORG/ramble-club.git
git push -u origin main
```

If you already have a repository, update it through your normal branch workflow. The CA certificate belongs in Git. Put database passwords and connection strings in Render's environment settings.

## 2. Deploy the Blueprint

In the [Render dashboard](https://dashboard.render.com/), choose **New → Blueprint**, connect the repository, and select the branch with the updated `render.yaml`. Fill in the prompted values:

- `PUBLIC_ORIGIN` — Storefront HTTPS origin, e.g. `https://ramble-club-storefront.onrender.com`.
- `RAMBLE_AUTH_ORIGIN` — Keycloak HTTPS origin, e.g. `https://ramble-club-auth.onrender.com`.
- `QA_BROKER_CALLBACK` — The exact callback for the Brandstore app, e.g. `https://auth-broker.qa-auto5.jivox.com/oauth/callback/<appId>`.
- `STOREFRONT_DATABASE_URL` — Supabase **Session pooler** URI in the form `postgresql://postgres.<project-ref>:<url-encoded-password>@<pooler-host>:5432/postgres`. Leave off query options. The storefront loads the CA from the repository.
- `KC_DB_URL_HOST` — The same Supabase pooler host, without `https://` or a port.
- `KC_DB_USERNAME` — `postgres.<project-ref>`, exactly as shown in Supabase.
- `KC_DB_PASSWORD` — The database password as entered in Supabase, with its original characters.

Use HTTPS origins without a trailing slash or path. Confirm the preview shows two **Free** web services and deploy. Check the actual `onrender.com` hostnames in the Dashboard. Render can add suffixes if names are in use. If a hostname differs, update the origin variables and the corresponding Keycloak client redirects before testing.

Render generates these values in the services' **Environment** tabs:

- **Storefront** — `ADMIN_PASSWORD` unlocks `/qa`.
- **Keycloak** — `KC_BOOTSTRAP_ADMIN_PASSWORD` is the initial password for `ramble-admin`. `RAMBLE_FIXTURE_PASSWORD` is the initial password for the synthetic shoppers. `RAMBLE_BROKER_CLIENT_SECRET` is the initial confidential broker client secret.

Keycloak imports the realm on first startup. After import, edit redirects and rotate credentials in Keycloak itself. Keep `QA_BROKER_CALLBACK` in sync in Render to update the simulator's callback allowlist. For membership administration, create a dedicated Keycloak user and set the storefront's `MEMBERSHIP_ADMIN_SUBJECTS` to that user's Keycloak ID.

## 3. Verify the deployment

Fill in the actual HTTPS origins. After idle periods, open both health URLs and wait for each to return its health JSON before starting an OAuth test.

```sh
SHOP='https://ramble-club-storefront.onrender.com'
AUTH='https://ramble-club-auth.onrender.com'

curl -fsS "$SHOP/health"
curl -fsS "$AUTH/health/ready"
curl -fsS "$AUTH/realms/ramble-club/.well-known/openid-configuration"
curl -fsS "$SHOP/.well-known/openid-configuration"
curl -fsS "$SHOP/feed.csv" -o /tmp/ramble-club-feed.csv
curl -sS -o /dev/null -w '%{http_code}\n' \
  "$SHOP/api/v1/realtime/member-prices?item_ids=SKU-1001"
```

Expect two healthy web services, discovery documents with the same Keycloak issuer, a CSV download, and **401** from the pricing call without a token. Sign in to the store as `alice` with the generated fixture password and check that Daybreak Pack has its Gold price.

In Brandstore, start with the direct Keycloak discovery URL, `brandstore-broker`, its generated secret, `client_secret_basic`, JWT, user ID claim `sub`, and scopes `openid profile email loyalty.read`. Set `apiBaseUrl` to `$SHOP/api/v1` and the real-time contract's `base_url` to `$SHOP`. Run **Test login** and verify that the brand token retrieves a member price. For simulator tests, use the storefront discovery URL and open `$SHOP/qa`.
