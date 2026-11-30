// Registers the real-time agent contract with Brandstore's data MCP: submit_contract, then activate_contract.
// Both make one live call to the pricing API with a test shopper's token, minted here and never printed.
//   DATA_MCP_URL       the agent's MCP URL (Multi Source Wizard → Real Time Agent row)
//   AGENT_ACCESS_KEY   the agent's access key (its key icon)
//   BROKER_CALLBACK    a redirect registered on brandstore-broker-public (hosted: QA_BROKER_CALLBACK); never followed
//   RAMBLE_FIXTURE_PASSWORD, TEST_SHOPPER (default alice), PUBLIC_ORIGIN, OIDC_ISSUER
// --check-only mints a token and calls the pricing API, without touching the data MCP.
import { readFileSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';

const contract = JSON.parse(readFileSync(new URL('./agent-contract.example.json', import.meta.url)));
const storefront = process.env.PUBLIC_ORIGIN ?? contract.base_url;
const issuer = process.env.OIDC_ISSUER ?? 'https://ramble-club-auth.onrender.com/realms/ramble-club';
const { DATA_MCP_URL: mcpUrl, AGENT_ACCESS_KEY: accessKey, BROKER_CALLBACK: callback, RAMBLE_FIXTURE_PASSWORD: password } = process.env;
const username = process.env.TEST_SHOPPER ?? 'alice';
const checkOnly = process.argv.includes('--check-only');
const missing = Object.entries({ BROKER_CALLBACK: callback, RAMBLE_FIXTURE_PASSWORD: password,
  ...(checkOnly ? {} : { DATA_MCP_URL: mcpUrl, AGENT_ACCESS_KEY: accessKey }) }).filter(([, value]) => !value).map(([name]) => name);
if (missing.length) {
  console.error('Set ' + missing.join(', ') + '.');
  process.exit(1);
}
// Free Render services can take a minute to wake; the data MCP's verification call allows 3 s.
const fetchManual = (url, init, ms = 90000) => fetch(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(ms) });

const doc = await fetchManual(issuer + '/.well-known/openid-configuration').then(response => response.json());
await fetchManual(storefront + '/health');

async function shopperToken() {
  const client = 'brandstore-broker-public';
  const state = randomBytes(18).toString('hex');
  const verifier = randomBytes(32).toString('base64url');
  const url = new URL(doc.authorization_endpoint);
  url.search = new URLSearchParams({ response_type: 'code', client_id: client, redirect_uri: callback, state,
    scope: 'openid loyalty.read', prompt: 'login',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256' });
  const page = await fetchManual(url);
  const form = [...(await page.text()).matchAll(/<form\b[^>]*>/gi)].map(match => match[0]).find(tag => tag.includes('id="kc-form-login"'));
  const action = form?.match(/\baction="([^"]+)"/i)?.[1];
  if (!action) throw new Error('Keycloak showed no login form (HTTP ' + page.status + '). Check BROKER_CALLBACK.');
  const login = await fetchManual(new URL(action.replaceAll('&amp;', '&'), page.url), {
    method: 'POST',
    headers: { cookie: page.headers.getSetCookie().map(value => value.split(';', 1)[0]).join('; ') },
    body: new URLSearchParams({ username, password, credentialId: '' }),
  });
  const redirect = login.status === 302 ? new URL(login.headers.get('location')) : null;
  const code = redirect?.searchParams.get('state') === state ? redirect.searchParams.get('code') : null;
  if (!code) throw new Error('Keycloak refused ' + username + ' (HTTP ' + login.status + '). Check RAMBLE_FIXTURE_PASSWORD.');
  const tokens = await fetchManual(doc.token_endpoint, {
    method: 'POST',
    body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: callback, client_id: client, code_verifier: verifier }),
  }).then(response => response.json());
  if (!tokens.access_token) throw new Error('Token exchange failed: ' + (tokens.error ?? 'no access token'));
  return tokens.access_token;
}

async function tool(name, args) {
  const response = await fetchManual(mcpUrl, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + accessKey, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(name + ': HTTP ' + response.status + ' ' + text.slice(0, 300));
  // Streamable HTTP answers with JSON or with one SSE event carrying it.
  const message = JSON.parse(response.headers.get('content-type')?.includes('text/event-stream')
    ? text.split(/\r?\n/).filter(line => line.startsWith('data:')).at(-1).slice(5) : text);
  if (message.error) throw new Error(name + ': ' + message.error.message);
  const body = message.result.content?.map(part => part.text).join('') ?? '';
  if (message.result.isError) throw new Error(name + ': ' + body);
  return JSON.parse(body);
}

const query = new URLSearchParams(contract.sample_request);
const priced = await fetchManual(storefront + contract.request.path + '?' + query, {
  headers: { authorization: 'Bearer ' + await shopperToken() },
});
const prices = priced.ok ? (await priced.json()).data : [];
console.log('Pricing API as ' + username + ': HTTP ' + priced.status + ', '
  + prices.map(row => row.item_id + ' ' + row.member_price + ' ' + row.currency).join(', '));
if (!priced.ok) process.exit(1);
if (checkOnly) process.exit(0);

// Each token lives 60 s, so submit and activate get one each.
const submitted = await tool('submit_contract', { contract: { ...contract, base_url: storefront, test_user_token: await shopperToken() } });
if (submitted.status !== 'verified') {
  console.error('submit_contract: ' + submitted.status + '\n' + JSON.stringify(submitted.errors ?? submitted.error ?? submitted.verification, null, 2));
  process.exit(1);
}
console.log('submit_contract: verified as version ' + submitted.version);
const activated = await tool('activate_contract', { version: submitted.version, test_user_token: await shopperToken() });
if (activated.status !== 'active') {
  console.error('activate_contract: ' + activated.status + '\n' + JSON.stringify(activated.error ?? activated.verification, null, 2));
  process.exit(1);
}
console.log('activate_contract: version ' + submitted.version + ' is active.');
