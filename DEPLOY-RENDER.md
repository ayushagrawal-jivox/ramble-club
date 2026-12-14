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

Keycloak imports the realm on first startup. After import, edit redirects and rotate credentials in Keycloak itself. The storefront uses `QA_BROKER_CALLBACK` to seed each client’s callback list and approve the broker origin. Later callbacks on that origin are managed in `/qa`; they do not require changing Render environment variables. For membership administration, create a dedicated Keycloak user and set the storefront's `MEMBERSHIP_ADMIN_SUBJECTS` to that user's Keycloak ID.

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

## Enable Google sign-in on Render

The storefront service serves the shop UI at its root URL. **Sign in** opens the deployed Keycloak realm, which displays Google as a sign-in option after you enable the provider.

1. Open `/admin/` on the actual Keycloak Render URL. Sign in as `ramble-admin` with the bootstrap admin password from the Keycloak service's environment. Select the `ramble-club` realm, then open **Identity providers → Add provider → Google**. Use the alias `google` and copy the **Redirect URI** shown on the form.
2. In **Google Cloud → Google Auth Platform**, set up the app's branding and audience. Choose **External** to support Google accounts outside your Workspace organization. Under **Clients**, create a **Web application** client and add the exact URI from Keycloak under **Authorized redirect URIs**. With the `google` alias, the URI ends in `/realms/ramble-club/broker/google/endpoint`. [Google OAuth client setup](https://developers.google.com/workspace/guides/create-credentials#web-application)
3. Enter the Google client ID and secret in the Keycloak provider form. Set the display name to **Continue with Google**, use the default scopes `openid profile email`, and save. [Keycloak Google provider setup](https://www.keycloak.org/docs/latest/server_admin/#_google)
4. Open the storefront in a private browser window, select **Sign in → Continue with Google**, and confirm **Your account** shows your own name and email. Repeat with a second Google account to verify separate profiles. New Google accounts start at Standard membership. Once storefront login works, run **Test login** in Brandstore with the same Keycloak issuer and choose Google there too.

The hosted Keycloak realm stores the provider configuration in Supabase. The redirect URI registered in Google is Keycloak's Google endpoint. Brandstore's app-specific callback stays in the Keycloak broker client's **Valid Redirect URIs**.

## Manage multiple Brandstore callbacks

Open the storefront’s `/qa` page with `ADMIN_PASSWORD`, select the Keycloak client, and edit **Callback URLs** (one exact URL per line). Save the list, then add the same URLs to that client’s **Valid Redirect URIs** in Keycloak. Keep callbacks for other apps that still need access. New apps on the approved broker origin do not require a Render redeploy.

The callback list is stored per client in Supabase and takes effect on the next proxy request. URLs must use the approved HTTPS broker origin and the path `/oauth/callback/<appId>`, with no wildcard, query or fragment. **Reset switches** preserves this list. Removing a callback here blocks the proxy immediately; remove it in Keycloak too to block direct authorization. The page does not modify Keycloak or hold its admin credentials.

`QA_BROKER_CALLBACK` remains the initial seed and approved-origin configuration for the Render launcher. Changing it does not overwrite saved lists. Moving to another broker hostname requires updating that environment value, redeploying, and editing the lists and Keycloak registration. Callback management does not change Google’s redirect URI.

## Upgrade an existing deployment and use the login tester

1. Push the updated source to the connected deployment branch and deploy the storefront. Existing Supabase tables are retained; startup creates the additional QA tables automatically. No database reset is needed.
2. In Keycloak, select `ramble-club`, then **Clients**. For each client you will test (`brandstore-broker`, `brandstore-broker-public`, and optionally `brandstore-broker-recovery`), add this exact URL to **Valid Redirect URIs** and **Valid post logout redirect URIs**:

   ```text
   https://ramble-club-storefront.onrender.com/qa/oauth/callback
   ```

   Use your actual storefront hostname if different, keep existing broker callbacks, and save. Restarting Keycloak does not update an already imported realm. Fresh realm imports include these tester URLs automatically.
3. Open `https://ramble-club-storefront.onrender.com/qa/login`, unlock with `ADMIN_PASSWORD`, and start with **Direct Keycloak — baseline**. Use `brandstore-broker` with its current Keycloak secret, Basic authentication and PKCE. For `brandstore-broker-public`, use no secret and keep PKCE enabled.
4. Choose the default provider or **Google**, then start login in the popup. Google requires the provider configuration above. The results verify state, token signatures/claims, user identity, own/other-customer access, and personalized prices. Try your account and a second QA account, signing out of the test session between them. Fresh sign-in can reauthenticate the current Keycloak account. Promote one through `/admin`, then rerun the API checks to verify the new discount. Standard members should receive retail prices (0% off) from the member-pricing endpoint.
5. Use **Refresh token & check APIs** and **Sign out of test session**. After logout, start a new test with **Allow existing SSO** to verify Keycloak’s session ended. Google can retain its own separate browser session. The tester is independent of the storefront’s shopping session.
6. Switch to **Proxy — applies QA switches** and use `/qa` to inject failures for the selected client. The `api_response` variants produce wrong types, duplicate/missing/extra IDs, empty results or HTML. The tester reports these as contract failures. Set a duration when saving switches; the UI defaults to 60 minutes. **Expire current tokens** remains active until reset, independently of the switch duration.
7. Run Brandstore’s own **Test login** using the storefront discovery URL to test the complete broker flow. The Ramble Club tester verifies the brand-side flow, not the broker’s implementation.

Test credentials stay server-side in the private storefront schema. Runs become unusable after 30 minutes and are removed by periodic cleanup; **Clear test credentials** or **Lock** removes the current run immediately. Closing the page clears browser memory but leaves server cleanup to the expiry. Clearing a run does not revoke the provider’s refresh grant; use logout or Keycloak session controls when needed. Raw tokens and client secrets are not included in results or request logs.

Wake both Render services before testing after an idle period. The tester uses an eight-second request timeout, so a cold start may fail a check until both services are ready.
