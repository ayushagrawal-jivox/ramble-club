import assert from 'node:assert/strict';
import { randomBytes, createHash } from 'node:crypto';

const storefront = process.env.PUBLIC_ORIGIN ?? 'http://localhost:4180';
const issuer = process.env.OIDC_ISSUER ?? 'http://localhost:8180/realms/ramble-club';
const clientSecret = process.env.BROKER_TEST_SECRET ?? 'ramble-broker-local-only';
const proxy = process.argv.includes('--proxy');
const discovery = proxy ? storefront + '/.well-known/openid-configuration' : issuer + '/.well-known/openid-configuration';
const callback = process.env.BROKER_TEST_CALLBACK ?? 'http://localhost:5020/oauth/callback/ramble-test';
const fixturePassword = process.env.BROKER_TEST_PASSWORD ?? 'ramble-demo-local';
const fetchManual = (url, init) => fetch(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(8000) });
const doc = await fetchManual(discovery).then(response => response.json());
assert.equal(doc.issuer, issuer);
assert.ok(doc.scopes_supported.includes('offline_access'));

async function exchange({ method, username = 'alice', scope = 'openid profile email loyalty.read' }) {
  const client = method === 'none' ? 'brandstore-broker-public' : 'brandstore-broker';
  const state = randomBytes(18).toString('hex');
  const verifier = randomBytes(32).toString('base64url');
  const url = new URL(doc.authorization_endpoint);
  url.search = new URLSearchParams({
    response_type: 'code', client_id: client, redirect_uri: callback, state, scope, prompt: 'login',
    ...(method === 'none' ? { code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256' } : {}),
  });
  let page = await fetchManual(url);
  if (proxy) {
    assert.equal(page.status, 302);
    const target = new URL(page.headers.get('location'));
    assert.equal(target.origin, new URL(issuer).origin);
    page = await fetchManual(target);
  }
  assert.equal(page.status, 200);
  const html = await page.text();
  const form = [...html.matchAll(/<form\b[^>]*>/gi)].map(match => match[0]).find(tag => tag.includes('id="kc-form-login"'));
  const action = form?.match(/\baction="([^"]+)"/i)?.[1];
  assert.ok(action, 'Expected a Keycloak login form');
  const submit = new URL(action.replaceAll('&amp;', '&'), page.url);
  assert.equal(submit.origin, new URL(issuer).origin);
  const accepted = await fetchManual(submit, {
    method: 'POST',
    headers: { cookie: page.headers.getSetCookie().map(value => value.split(';', 1)[0]).join('; ') },
    body: new URLSearchParams({ username, password: fixturePassword, credentialId: '' }),
  });
  assert.equal(accepted.status, 302, 'Expected callback without following it');
  const redirect = new URL(accepted.headers.get('location'));
  assert.equal(redirect.origin + redirect.pathname, callback);
  assert.equal(redirect.searchParams.get('state'), state);
  const code = redirect.searchParams.get('code');
  assert.ok(code, 'Expected authorization code');
  const grant = (fields, target = doc.token_endpoint) => fetchManual(target, {
    method: 'POST',
    headers: method === 'basic' ? { authorization: 'Basic ' + Buffer.from(client + ':' + clientSecret).toString('base64') } : {},
    body: new URLSearchParams({ ...fields,
      ...(method !== 'basic' ? { client_id: client } : {}),
      ...(method === 'post' ? { client_secret: clientSecret } : {}),
    }),
  });
  const response = await grant({
    grant_type: 'authorization_code', code, redirect_uri: callback,
    ...(method === 'none' ? { code_verifier: verifier } : {}),
  });
  assert.equal(response.status, 200, 'Expected successful code exchange');
  const tokens = await response.json();
  assert.ok(tokens.refresh_token);
  assert.equal(tokens.expires_in, 60);
  return { tokens, grant };
}

const raw = token => Buffer.from(token.split('.')[1], 'base64url').toString();
for (const method of ['basic', 'post', 'none']) {
  const { tokens, grant } = await exchange({ method, scope: 'openid profile email loyalty.read' + (method === 'none' ? ' offline_access' : '') });
  const priced = await fetchManual(storefront + '/api/v1/realtime/member-prices?item_ids=SKU-1001', {
    headers: { authorization: 'Bearer ' + tokens.access_token },
  });
  assert.equal(priced.status, 200);
  const [price] = (await priced.json()).data;
  assert.equal(price.member_price, 89.10);
  assert.equal(price.currency, 'USD');
  if (method === 'none') assert.equal(JSON.parse(raw(tokens.refresh_token)).typ, 'Offline');
  const refreshed = await grant({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token },
    proxy ? storefront + '/oauth/refresh' : doc.token_endpoint);
  assert.equal(refreshed.status, 200, 'Expected successful refresh');
  assert.ok((await refreshed.json()).access_token);
  console.log(method + ': code exchange, member pricing, and refresh passed' + (method === 'none' ? ' (offline token)' : ''));
}
if (process.argv.includes('--fixtures')) {
  const carol = (await exchange({ method: 'basic', username: 'carol' })).tokens;
  const numeric = /"customer_number"\s*:\s*9007199254740993(?=[,}])/;
  for (const token of [carol.access_token, carol.id_token]) assert.match(raw(token), numeric);
  const info = await fetchManual(doc.userinfo_endpoint, { headers: { authorization: 'Bearer ' + carol.access_token } });
  assert.equal(info.status, 200);
  assert.match(await info.text(), numeric);
  const dave = (await exchange({ method: 'basic', username: 'dave' })).tokens;
  for (const token of [dave.access_token, dave.id_token]) assert.equal(Object.hasOwn(JSON.parse(raw(token)), 'email'), false);
  const daveInfo = await fetchManual(doc.userinfo_endpoint, { headers: { authorization: 'Bearer ' + dave.access_token } });
  assert.equal(daveInfo.status, 200);
  assert.equal(Object.hasOwn(await daveInfo.json(), 'email'), false);
  console.log('Carol’s numeric claim and Dave’s missing email verified in both JWTs and userinfo.');
}


if (process.argv.includes('--opaque')) {
  const password = process.env.ADMIN_PASSWORD;
  assert.ok(proxy && password, '--opaque requires --proxy and the ADMIN_PASSWORD for a disposable QA instance');
  const config = storefront + '/api/qa/config?client=brandstore-broker';
  const adminHeaders = { authorization: 'Bearer ' + password, 'content-type': 'application/json' };
  const before = await fetchManual(config, { headers: adminHeaders });
  assert.equal(before.status, 200);
  const initial = await before.json();
  assert.equal(initial.expireBefore, 0, 'Use a client without an active expiry cutoff');
  assert.equal(Object.keys(initial.switches ?? {}).length, 0, 'Use a client with no switches set');
  assert.equal((initial.required ?? []).length, 0, 'Use a client with no parameter rules set');
  try {
    const save = await fetchManual(config, { method: 'PUT', headers: adminHeaders, body: JSON.stringify({ switches: { opaque: true } }) });
    assert.equal(save.status, 200);
    const { tokens, grant } = await exchange({ method: 'basic' });
    assert.match(tokens.access_token, /^ramble_opaque_/);
    const headers = { authorization: 'Bearer ' + tokens.access_token };
    for (const url of [doc.userinfo_endpoint, storefront + '/api/v1/me', storefront + '/api/v1/realtime/member-prices?item_ids=SKU-1001']) {
      assert.equal((await fetchManual(url, { headers })).status, 200);
    }
    const refreshed = await grant({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token }, storefront + '/oauth/refresh');
    assert.equal(refreshed.status, 200);
    assert.match((await refreshed.json()).access_token, /^ramble_opaque_/);
    console.log('Opaque handles work with real Keycloak tokens for APIs, userinfo, and refresh.');
  } finally {
    assert.equal((await fetchManual(config, { method: 'DELETE', headers: adminHeaders })).status, 200);
  }
}
