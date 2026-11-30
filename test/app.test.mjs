import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { Readable } from 'node:stream';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { createApp } from '../src/app.mjs';
import { openPostgresStore } from '../src/store.mjs';

const origin = 'http://localhost:4180';
const issuer = 'http://localhost:8180/realms/ramble-club';
const clientId = 'ramble-storefront';
const audience = 'ramble-pricing';
const alice = 'a11de000-0000-4000-8000-000000001001';
const bob = 'a11de000-0000-4000-8000-000000001002';
const carol = 'a11de000-0000-4000-8000-000000001003';
const keys = await generateKeyPair('RS256');
const publicKey = { ...await exportJWK(keys.publicKey), kid: 'test-key', alg: 'RS256' };
const sign = (sub, aud, exp, payload = {}) => new SignJWT(payload)
  .setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
  .setIssuer(issuer).setAudience(aud).setSubject(sub).setIssuedAt().setExpirationTime(exp)
  .sign(keys.privateKey);
const mint = (sub = alice, { aud = audience, exp = '2m', scope = 'openid loyalty.read', typ = 'Bearer', profile = {} } = {}) =>
  sign(sub, aud, exp, { scope, typ, azp: clientId, ...profile });
function request(app, url, { method = 'GET', headers = {}, body } = {}) {
  const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), { url, method, headers });
  const result = { headers: {} };
  const res = {
    setHeader(k, v) { result.headers[k.toLowerCase()] = v; },
    removeHeader(k) { delete result.headers[k.toLowerCase()]; },
    writeHead(status, fields = {}) {
      result.status = status;
      for (const [key, value] of Object.entries(fields)) this.setHeader(key, value);
      return this;
    },
    end(value) { result.body = value; },
  };
  return app.handler(req, res).then(() => ({
    ...result, json: () => JSON.parse(result.body), cookie: () => result.headers['set-cookie'].at(-1).split(';')[0],
  }));
}
function fakeProvider(t, options = {}) {
  const state = { nonce: '', verifierChallenge: '', subject: alice, exchanges: 0, refreshes: 0, ...options };
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input.url ?? input.href);
    assert.equal(url.origin, 'http://localhost:8180');
    if (url.pathname.endsWith('/certs')) return Response.json({ keys: [publicKey] });
    assert.ok(url.pathname.endsWith('/token'));
    const form = init.body;
    assert.equal(form.get('client_id'), clientId);
    if (form.get('grant_type') === 'refresh_token') {
      state.refreshes++;
      assert.equal(form.get('refresh_token'), 'test-refresh');
      await new Promise(resolve => setImmediate(resolve));
      return Response.json({ token_type: 'Bearer', access_token: await mint(state.subject, { profile: state.profile }) });
    }
    state.exchanges++;
    assert.equal(form.get('redirect_uri'), origin + '/auth/callback');
    assert.equal(form.get('code'), 'test-code');
    assert.equal(createHash('sha256').update(form.get('code_verifier')).digest('base64url'), state.verifierChallenge);
    return Response.json({
      token_type: 'Bearer', access_token: await mint(state.subject, { exp: state.exp ?? '2m', profile: state.profile }),
      refresh_token: 'test-refresh', id_token: await sign(state.subject, clientId, '2m', { nonce: state.badNonce ? 'wrong' : state.nonce }),
    });
  });
  return state;
}
async function begin(app, provider, route = '/auth/login') {
  const start = await request(app, route);
  assert.equal(start.status, 303);
  const result = new URL(start.headers.location);
  assert.equal(result.origin, 'http://localhost:8180');
  assert.equal(result.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(result.searchParams.get('scope'), 'openid profile email loyalty.read');
  assert.equal(result.pathname.split('/').at(-1), route === '/auth/register' ? 'registrations' : 'auth');
  provider.nonce = result.searchParams.get('nonce');
  provider.verifierChallenge = result.searchParams.get('code_challenge');
  return { cookie: start.cookie(), path: '/auth/callback?code=test-code&state=' + result.searchParams.get('state') };
}
const endpoint = '/api/v1/realtime/member-prices';
const lookup = endpoint + '?item_ids=SKU-1001,missing';
const bearer = token => ({ authorization: 'Bearer ' + token });

test('public catalog and CSV contain no member prices', async t => {
  const app = createApp({ origin, issuer, database: ':memory:' });
  t.after(app.close);
  const home = await request(app, '/');
  assert.match(home.body.toString(), /Ramble Club/);
  assert.equal(home.headers['referrer-policy'], 'same-origin');
  const response = await request(app, '/api/catalog');
  assert.equal(response.json().items.length, 20);
  assert.equal(response.json().shopper, null);
  assert.ok(!Object.hasOwn(response.json(), 'memberPrices'));
  const csv = (await request(app, '/feed.csv')).body;
  const [header, first, , , quoted] = csv.split('\r\n');
  assert.equal(header, 'item_id,product_name,product_image,gallery_image_1,sub_title,description,category,current_price,currency,'
    + 'discount_percentage,rating_value,rating_count,custom_badge_1_label,custom_badge_1_value,'
    + 'purchase_link_1_retailer_name,purchase_link_1_purchase_link,purchase_link_1_retailer_logo_url');
  assert.equal(first, 'SKU-1001,Daybreak Pack,http://localhost:4180/images/SKU-1001.svg,http://localhost:4180/images/SKU-1001.svg,'
    + 'Carry · In stock,A 22-liter daypack for long walks and short weekends.,Carry,99.00,USD,0,3.8,18,Members,Club pricing,'
    + 'Ramble Club,http://localhost:4180/?item=SKU-1001,http://localhost:4180/images/ramble-club-logo.svg');
  assert.match(quoted, /^SKU-1004,Afterglow Lantern,[^"]*,"A dimmable camp light with a warm, quiet glow\.",Camp,58\.00,/);
  assert.match(csv, /SKU-1020,Wayfarer Lantern,[^\r]*,Camp · Out of stock,/);
  assert.doesNotMatch(csv, /member_price/);
  const image = await request(app, '/images/SKU-1001.svg');
  assert.equal(image.status, 200);
  assert.equal(image.headers['content-type'], 'image/svg+xml');
  assert.match(image.body, /^<svg xmlns="http:\/\/www.w3.org\/2000\/svg"[^>]*color="#5d755f"><rect [^>]*fill="#e4e9dc"\/><path /);
  assert.equal((await request(app, '/images/SKU-9999.svg')).status, 404);
  const logo = await request(app, '/images/ramble-club-logo.svg');
  assert.equal(logo.status, 200);
  assert.equal(logo.headers['content-type'], 'image/svg+xml');
  assert.match(logo.body.toString(), /^<svg xmlns="http:\/\/www.w3.org\/2000\/svg"[^>]*><circle /);
  assert.match((await request(app, '/art.js')).body.toString(), /export const shapes/);
  assert.equal((await request(app, lookup)).status, 401);
});
test('pricing verifies JWT, audience, scope, tier and the GET/POST contracts', async t => {
  fakeProvider(t);
  const app = createApp({ origin, issuer, database: ':memory:' });
  t.after(app.close);
  const a = await mint(), c = await mint(carol);
  const first = await request(app, lookup, { headers: bearer(a) });
  assert.equal(first.status, 200);
  assert.equal(first.headers['cache-control'], 'no-store');
  assert.equal(first.json().data[0].member_price, 89.1);
  assert.equal(first.json().data[0].currency, 'USD');
  const standard = await request(app, lookup, { headers: bearer(await mint(bob)) });
  assert.equal(standard.status, 200);
  assert.equal(standard.json().data[0].member_price, 99);
  assert.equal(first.json().errors[0].error_code, 'not_found');
  assert.equal(first.json().errors[0].error_id, 'missing');
  assert.equal(Object.hasOwn(first.json().errors[0], 'item_id'), false);
  const second = await request(app, endpoint, {
    method: 'POST', body: { items: [{ item_id: 'SKU-1001' }] },
    headers: { 'content-type': 'application/json', 'x-brand-token': c },
  });
  assert.equal(second.json().data[0].member_price, 94.05);
  const cases = [
    [await mint(alice, { scope: 'openid' }), 403, 'insufficient_scope'],
    [await mint(alice, { aud: 'other' }), 401, 'invalid_token'],
    [await mint(alice, { exp: '1s ago' }), 401, 'invalid_token'],
    [await mint(alice, { typ: 'ID' }), 401, 'invalid_token'],
    ['garbage', 401, 'invalid_token'],
  ];
  for (const [token, status, code] of cases) {
    const response = await request(app, lookup, { headers: bearer(token) });
    assert.equal(response.status, status);
    assert.equal(response.json().error, code);
    assert.equal(response.json().errors[0].error_code, code);
  }
  const over = await request(app, endpoint + '?item_ids=' + Array(101).fill('SKU-1001').join(','), { headers: bearer(a) });
  assert.equal(over.status, 400);
});
test('storefront binds login to the browser, refreshes once, persists a session and signs out', async t => {
  const provider = fakeProvider(t, { exp: '5s' });
  const directory = mkdtempSync(join(tmpdir(), 'ramble-store-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const settings = { origin, issuer, database: join(directory, 'store.sqlite') };
  const app = createApp(settings);
  const attempt = await begin(app, provider);
  assert.equal((await request(app, attempt.path)).headers.location, '/?login=invalid');
  assert.equal(provider.exchanges, 0);
  const signedIn = await request(app, attempt.path, { headers: { cookie: attempt.cookie } });
  assert.equal(signedIn.headers.location, '/');
  assert.match(signedIn.headers['set-cookie'].at(-1), /HttpOnly; SameSite=Lax/);
  assert.equal(provider.exchanges, 1);
  assert.equal((await request(app, attempt.path, { headers: { cookie: attempt.cookie } })).headers.location, '/?login=invalid');
  app.close();
  const restarted = createApp(settings);
  t.after(restarted.close);
  const headers = { cookie: signedIn.cookie() };
  const prices = await Promise.all([request(restarted, '/api/catalog', { headers }), request(restarted, '/api/catalog', { headers })]);
  assert.equal(provider.refreshes, 1);
  assert.equal(prices[0].json().shopper.name, 'Alice');
  assert.deepEqual(prices[0].json(), prices[1].json());
  assert.equal((await request(restarted, '/auth/logout', { method: 'POST', headers })).status, 403);
  assert.equal((await request(restarted, '/auth/logout', { method: 'POST', headers: { ...headers, origin: 'null' } })).status, 403);
  assert.equal((await request(restarted, '/auth/logout', { method: 'POST', headers: { ...headers, origin } })).status, 303);
  assert.equal((await request(restarted, '/api/catalog', { headers })).json().shopper, null);
});
test('callback rejects a mismatched nonce and handles cancellation', async t => {
  const provider = fakeProvider(t, { badNonce: true });
  const app = createApp({ origin, issuer, database: ':memory:' });
  t.after(app.close);
  const attempt = await begin(app, provider);
  const headers = { cookie: attempt.cookie };
  assert.equal((await request(app, attempt.path, { headers })).headers.location, '/?login=failed');
  const retry = await begin(app, provider);
  const cancel = retry.path.replace('code=test-code', 'error=access_denied');
  assert.equal((await request(app, cancel, { headers: { cookie: retry.cookie } })).headers.location, '/?login=cancelled');
  assert.equal(provider.exchanges, 1);
});


test('two self-registered identities get only their own profiles', async t => {
  const app = createApp({ origin, issuer, database: ':memory:', registrationEnabled: true });
  t.after(app.close);
  const identity = (given_name, family_name, email) => ({ given_name, family_name, email });
  const userA = { subject: 'qa-a', profile: identity('River', 'Tester', 'river@example.test') };
  const userB = { subject: 'qa-b', profile: identity('Taylor', 'Tester', 'taylor@example.test') };
  const provider = fakeProvider(t);
  const register = async user => {
    Object.assign(provider, user);
    const attempt = await begin(app, provider, '/auth/register');
    const response = await request(app, attempt.path, { headers: { cookie: attempt.cookie } });
    assert.equal(response.headers.location, '/');
    return { cookie: response.cookie() };
  };
  const sessionA = await register(userA), sessionB = await register(userB);
  for (const [headers, other, user] of [[sessionA, userB, userA], [sessionB, userA, userB]]) {
    const result = await request(app, '/api/catalog', { headers });
    assert.equal(result.headers['cache-control'], 'no-store');
    assert.deepEqual(result.json().shopper, {
      name: user.profile.given_name + ' Tester', email: user.profile.email, tier: null,
    });
    assert.equal(Object.hasOwn(result.json(), 'memberPrices'), false);
    assert.ok(!result.body.includes(other.profile.email));
    const token = await mint(user.subject, { profile: user.profile });
    const self = await request(app, '/api/v1/me?user_id=' + other.subject, { headers: bearer(token) });
    assert.equal(self.headers['cache-control'], 'no-store');
    assert.deepEqual(self.json().customer, { id: user.subject, ...result.json().shopper });
  }
  assert.equal((await request(app, '/api/v1/me', { headers: sessionA })).status, 401);
  assert.equal((await request(app, '/api/catalog')).json().shopper, null);
});

test('only an allowed administrator can change a tier, and pricing reads the persisted tier without re-login', async t => {
  const provider = fakeProvider(t);
  const directory = mkdtempSync(join(tmpdir(), 'ramble-membership-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const settings = { origin, issuer, database: join(directory, 'store.sqlite'), adminSubjects: [alice] };
  let app = createApp(settings);
  t.after(() => app.close());
  const signIn = async (subject, profile) => {
    Object.assign(provider, { subject, profile });
    const attempt = await begin(app, provider);
    const response = await request(app, attempt.path, { headers: { cookie: attempt.cookie } });
    assert.equal(response.headers.location, '/');
    return { cookie: response.cookie() };
  };
  const admin = await signIn(alice, { given_name: 'Alice', email: 'alice@example.test' });
  const target = 'qa-new-user';
  const shopper = await signIn(target, { given_name: 'New Shopper', email: 'qa@example.test' });
  const token = bearer(await mint(target, { profile: { email: 'qa@example.test' } }));
  const update = (headers, tier, subject = target) => request(app, '/api/admin/membership', {
    method: 'PATCH', headers: { 'content-type': 'application/json', ...headers }, body: { subject, tier },
  });
  const roster = '/api/admin/accounts';
  const updateHeaders = { ...admin, origin };
  assert.equal((await request(app, '/admin')).headers.location, '/auth/login?next=admin');
  assert.equal((await request(app, roster)).status, 401);
  assert.equal((await request(app, roster, { headers: shopper })).status, 403);
  assert.equal((await request(app, roster, { headers: token })).status, 401);
  assert.equal((await update({ ...shopper, origin }, 'Gold')).status, 403);
  assert.equal((await update({ ...admin, origin: 'https://unrelated.example' }, 'Gold')).status, 403);
  assert.equal((await update(updateHeaders, 'Platinum')).status, 400);
  assert.equal((await update(updateHeaders, 'Gold', 'missing')).status, 404);
  assert.equal((await request(app, '/admin', { headers: admin })).status, 200);
  const found = (await request(app, roster + '?q=QA%40EXAMPLE.TEST', { headers: admin })).json();
  assert.deepEqual(found.tiers, { Standard: 0, Silver: 5, Gold: 10 });
  assert.deepEqual(found.accounts.map(row => [row.subject, row.tier]), [[target, 'Standard']]);
  assert.equal((await request(app, lookup, { headers: token })).json().data[0].member_price, 99);

  for (const [tier, price] of [['Silver', 94.05], ['Gold', 89.10]]) {
    const saved = await update(updateHeaders, tier);
    assert.equal(saved.json().account.tier, tier);
    assert.equal((await request(app, '/api/catalog', { headers: shopper })).json().memberPrices[0].member_price, price);
    assert.equal((await request(app, lookup, { headers: token })).json().data[0].member_price, price);
    assert.equal((await request(app, '/api/v1/me', { headers: token })).json().customer.tier, tier);
  }
  app.close();
  app = createApp(settings);
  assert.equal((await request(app, '/api/catalog', { headers: shopper })).json().shopper.tier, 'Gold');
  assert.equal((await update(updateHeaders, 'Standard')).status, 200);
  assert.equal((await request(app, lookup, { headers: token })).json().data[0].member_price, 99);
  assert.equal(Object.hasOwn((await request(app, '/api/catalog', { headers: shopper })).json(), 'memberPrices'), false);
  assert.equal((await request(app, '/api/catalog', { headers: admin })).json().shopper.tier, 'Gold');
  assert.equal((await request(app, '/api/catalog')).json().items[0].cents, 9900);
  assert.equal(provider.exchanges, 2);
});

test('lookup fixtures enforce account ownership and expose an extractable oversized field', async t => {
  fakeProvider(t);
  const app = createApp({ origin, issuer, database: ':memory:' });
  t.after(app.close);
  const headers = bearer(await mint());
  const me = (await request(app, '/api/v1/me', { headers })).json().customer;
  assert.deepEqual((await request(app, '/api/v1/customers/' + me.id + '/loyalty', { headers })).json(),
    { points: 1250, tier: 'gold' });
  assert.equal((await request(app, '/api/v1/customers/' + bob + '/loyalty', { headers })).status, 403);
  const large = (await request(app, '/api/v1/me/large', { headers })).json();
  assert.equal(large.customer.id, alice);
  assert.ok(Buffer.byteLength(large.payload) > 16 * 1024);
  assert.equal((await request(app, '/api/v1/me/large')).status, 401);
  assert.equal((await request(app, '/auth/register')).status, 404);
  assert.doesNotMatch((await request(app, '/')).body, /Create account/);
  assert.equal((await request(app, '/qa')).status, 404);
  assert.equal((await request(app, '/oauth/token', { method: 'POST' })).status, 404);
});

test('QA admin rejects unauthenticated requests and per-client changes reach authenticated brand APIs', async t => {
  fakeProvider(t);
  const key = 'ramble-synthetic-qa-password';
  const app = createApp({ origin, issuer, database: ':memory:', qaPassword: key,
    qaClients: { [clientId]: ['http://localhost:4180/auth/callback'] } });
  t.after(app.close);
  const client = '?client=' + clientId;
  const config = '/api/qa/config' + client;
  const log = '/api/qa/log' + client;
  const qa = { ...bearer(key), 'content-type': 'application/json' };
  assert.equal((await request(app, '/api/qa/clients')).status, 401);
  assert.equal((await request(app, config, { method: 'PUT', body: { switches: { api_cacheable: true } } })).status, 401);
  assert.equal((await request(app, config, { method: 'PUT', headers: qa,
    body: { switches: { api_cacheable: true, lookup_error: true } } })).status, 200);
  const headers = bearer(await mint());
  const result = await request(app, lookup, { headers });
  assert.equal(result.status, 200);
  assert.equal(result.headers['cache-control'], undefined);
  assert.equal((await request(app, '/api/v1/me', { headers })).status, 500);
  const logs = (await request(app, log, { headers: qa })).json().entries;
  assert.deepEqual(logs[0].applied, ['api_cacheable', 'lookup_error']);
  assert.ok(!JSON.stringify(logs).includes(headers.authorization));
  assert.equal((await request(app, log, { method: 'DELETE', headers: qa })).status, 200);
  assert.deepEqual((await request(app, log, { headers: qa })).json().entries, []);
  assert.equal((await request(app, config, { method: 'DELETE', headers: qa })).status, 200);
  assert.equal((await request(app, '/api/v1/me', { headers })).status, 200);
});

const postgresUrl = process.env.RAMBLE_TEST_POSTGRES_URL;

test('QA callback and tester endpoints require admin access and bind results to the initiating browser', async t => {
  const qaPassword = 'qa-test-admin-password-at-least-24';
  const secureOrigin = 'https://shop.example.test';
  const app = createApp({ origin: secureOrigin, issuer, database: ':memory:', qaPassword,
    qaClients: { 'brandstore-broker': ['https://broker.example.test/oauth/callback/first'] } });
  t.after(app.close);
  const headers = { ...bearer(qaPassword), 'content-type': 'application/json' };
  for (const path of ['/api/qa/callbacks?client=brandstore-broker', '/api/qa/login/run?id=unknown', '/api/qa/contract']) {
    assert.equal((await request(app, path)).status, 401);
  }
  const body = { client: 'brandstore-broker', mode: 'proxy', auth: 'basic', secret: 'fixture-secret',
    pkce: true, provider: 'default', prompt: 'login' };
  assert.equal((await request(app, '/api/qa/login/start', { method: 'POST', body })).status, 401);
  const page = await request(app, '/qa/login');
  assert.equal(page.status, 200);
  assert.match(page.headers['content-security-policy'], /script-src 'self'/);
  assert.equal((await request(app, '/qa-login.js')).status, 200);
  const callbacks = '/api/qa/callbacks?client=brandstore-broker';
  const urls = ['https://broker.example.test/oauth/callback/first', 'https://broker.example.test/oauth/callback/second'];
  assert.equal((await request(app, callbacks, { method: 'PUT', headers, body: { urls } })).status, 200);
  assert.deepEqual((await request(app, callbacks, { headers })).json().urls, urls);
  assert.equal((await request(app, callbacks, { method: 'PUT', headers,
    body: { urls: ['https://unknown.example/oauth/callback/one'] } })).status, 400);
  const started = await request(app, '/api/qa/login/start', { method: 'POST', headers, body });
  assert.equal(started.status, 200);
  const cookie = started.headers['set-cookie'];
  assert.match(cookie, /^__Host-ramble_qa=/);
  assert.match(cookie, /HttpOnly; SameSite=Lax; Secure/);
  const browserHeaders = { ...headers, cookie: cookie.split(';')[0] };
  const id = started.json().id;
  const runPath = '/api/qa/login/run?id=' + id;
  assert.equal((await request(app, runPath, { headers })).status, 400);
  assert.equal((await request(app, runPath, { headers: browserHeaders })).status, 200);
  assert.ok(!JSON.stringify(started.json()).includes(body.secret));
  const url = new URL(started.json().authorizationUrl);
  const callback = '/qa/oauth/callback?' + new URLSearchParams({ state: url.searchParams.get('state'), error: 'access_denied' });
  await request(app, callback); // another browser cannot consume the state
  await request(app, callback, { headers: browserHeaders });
  assert.equal((await request(app, runPath, { headers: browserHeaders })).json().phase, 'failed');
  const replay = await request(app, callback, { headers: browserHeaders });
  assert.match(replay.body, /State did not match/);
  await request(app, '/api/qa/login/clear', { method: 'POST', headers: browserHeaders, body: { id } });
  assert.equal((await request(app, runPath, { headers: browserHeaders })).status, 400);
  assert.equal((await request(app, '/api/qa/contract', { headers })).json().base_url, secureOrigin);
});

test('Postgres persists pending logins, sessions, membership changes and QA state across restarts', {
  skip: !postgresUrl,
}, async t => {
  const subject = randomUUID();
  const provider = fakeProvider(t, { subject, exp: '5s', profile: { given_name: 'Postgres Shopper' } });
  const qaPassword = 'ramble-postgres-test-password';
  const qaHeaders = { ...bearer(qaPassword), 'content-type': 'application/json' };
  const config = '/api/qa/config?client=' + clientId;
  const log = '/api/qa/log?client=' + clientId;
  const caFile = process.env.RAMBLE_TEST_POSTGRES_CA_FILE;
  const connect = async () => createApp({
    origin, issuer, qaPassword, adminSubjects: [subject],
    qaClients: { [clientId]: [origin + '/auth/callback'] },
    storage: await openPostgresStore(postgresUrl, issuer, true, caFile ? readFileSync(caFile, 'utf8') : undefined),
  });
  let app = await connect();
  t.after(() => app.close());
  await request(app, config, { method: 'DELETE', headers: qaHeaders });
  await request(app, log, { method: 'DELETE', headers: qaHeaders });
  const entry = await begin(app, provider);
  await app.close();
  app = await connect();
  const signedIn = await request(app, entry.path, { headers: { cookie: entry.cookie } });
  assert.equal(signedIn.headers.location, '/');
  assert.equal((await request(app, entry.path, { headers: { cookie: entry.cookie } })).headers.location, '/?login=invalid');
  const session = { cookie: signedIn.cookie() };
  const change = await request(app, '/api/admin/membership', {
    method: 'PATCH', headers: { ...session, origin, 'content-type': 'application/json' },
    body: { subject, tier: 'Silver' },
  });
  assert.equal(change.json().account.tier, 'Silver');
  assert.equal((await request(app, config, { method: 'PUT', headers: qaHeaders,
    body: { switches: { api_cacheable: true } } })).status, 200);
  assert.equal((await request(app, lookup, { headers: bearer(await mint(subject)) })).status, 200);
  await app.close();
  app = await connect();
  assert.equal((await request(app, '/api/catalog', { headers: session })).json().memberPrices[0].member_price, 94.05);
  assert.equal((await request(app, config, { headers: qaHeaders })).json().switches.api_cacheable, true);
  assert.deepEqual((await request(app, log, { headers: qaHeaders })).json().entries[0].applied, ['api_cacheable']);
});
