const host = 'http://localhost:8180';
const alias = 'google';
const clientId = process.env.GOOGLE_CLIENT_ID;
const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
const password = process.env.KC_BOOTSTRAP_ADMIN_PASSWORD ?? 'local-admin-only';
if (!clientId || !clientSecret) {
  throw new Error('Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in your environment.');
}

async function request(path, options = {}) {
  const response = await fetch(host + path, {
    ...options, redirect: 'error', signal: AbortSignal.timeout(10000),
  });
  return response;
}

const login = await request('/realms/master/protocol/openid-connect/token', {
  method: 'POST',
  body: new URLSearchParams({
    client_id: 'admin-cli', grant_type: 'password',
    username: process.env.KC_BOOTSTRAP_ADMIN_USERNAME ?? 'local-admin', password,
  }),
});
if (!login.ok) throw new Error('Could not authenticate to local Keycloak: HTTP ' + login.status);
const admin = (await login.json()).access_token;
const headers = { authorization: 'Bearer ' + admin, 'content-type': 'application/json' };
const base = '/admin/realms/ramble-club/identity-provider/instances';
const existing = await request(base + '/' + alias, { headers });
if (!existing.ok && existing.status !== 404) {
  throw new Error('Could not inspect the local provider: HTTP ' + existing.status);
}
const current = existing.ok ? await existing.json() : {};
const payload = {
  ...current,
  alias, displayName: 'Continue with Google', providerId: 'google', enabled: true, trustEmail: false,
  firstBrokerLoginFlowAlias: 'first broker login', storeToken: false,
  config: {
    ...current.config, clientId, clientSecret, defaultScope: 'openid profile email',
    prompt: 'select_account', useJwksUrl: 'true',
  },
};
const save = await request(existing.ok ? base + '/' + alias : base, {
  method: existing.ok ? 'PUT' : 'POST', headers, body: JSON.stringify(payload),
});
if (!save.ok) throw new Error('Google provider could not be saved: HTTP ' + save.status);
console.log('Google is enabled. In your Google Web application client, allow:');
console.log(host + '/realms/ramble-club/broker/google/endpoint');
